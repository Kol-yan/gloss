//! Stateful, chunk-safe conversion from interleaved device samples to small
//! mono PCM16 frames at the rate expected by the streaming speech endpoint.

pub const STREAM_RATE: u32 = 16_000;
pub const FRAME_SAMPLES: usize = 320;
const MAX_CHANNELS: usize = 32;

#[derive(Debug, Clone, PartialEq)]
pub struct Pcm16Frame {
    pub samples: Vec<i16>,
    /// RMS level in the range 0.0 to 1.0, for the recording indicator.
    pub level: f32,
}

impl Pcm16Frame {
    /// Encodes the frame as little-endian PCM16 with no container header.
    pub fn bytes_le(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.samples.len() * 2);
        for sample in &self.samples {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        bytes
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConversionError {
    InvalidSampleRate,
    InvalidChannelCount,
    IncompleteChannelFrame,
    AlreadyFinished,
}

/// Converts successive interleaved sample slices without resetting channel
/// position or resampling phase at callback boundaries.
pub struct StreamingPcm16Converter {
    source_rate: u32,
    channels: usize,
    channel_tail: Vec<f32>,
    mono: Vec<f32>,
    mono_base: u64,
    total_input: u64,
    next_output: u64,
    frame: Vec<i16>,
    frame_energy: f64,
    finished: bool,
}

impl StreamingPcm16Converter {
    pub fn new(source_rate: u32, channels: usize) -> Result<Self, ConversionError> {
        if source_rate == 0 {
            return Err(ConversionError::InvalidSampleRate);
        }
        if channels == 0 || channels > MAX_CHANNELS {
            return Err(ConversionError::InvalidChannelCount);
        }
        Ok(Self {
            source_rate,
            channels,
            channel_tail: Vec::with_capacity(channels),
            mono: Vec::with_capacity(8),
            mono_base: 0,
            total_input: 0,
            next_output: 0,
            frame: Vec::with_capacity(FRAME_SAMPLES),
            frame_energy: 0.0,
            finished: false,
        })
    }

    pub fn push_interleaved(&mut self, data: &[f32]) -> Result<Vec<Pcm16Frame>, ConversionError> {
        if self.finished {
            return Err(ConversionError::AlreadyFinished);
        }

        let mut cursor = 0;
        if !self.channel_tail.is_empty() {
            let needed = self.channels - self.channel_tail.len();
            let take = needed.min(data.len());
            self.channel_tail.extend_from_slice(&data[..take]);
            cursor += take;
            if self.channel_tail.len() == self.channels {
                let value = downmix(&self.channel_tail);
                self.push_mono(value);
                self.channel_tail.clear();
            }
        }

        let full_length = ((data.len() - cursor) / self.channels) * self.channels;
        let full_end = cursor + full_length;
        for input_frame in data[cursor..full_end].chunks_exact(self.channels) {
            self.push_mono(downmix(input_frame));
        }
        self.channel_tail.extend_from_slice(&data[full_end..]);

        let mut frames = Vec::new();
        self.emit_available(false, &mut frames);
        self.trim_source();
        Ok(frames)
    }

    /// Flushes the final resampling sample and a short last PCM frame.
    pub fn finish(&mut self) -> Result<Vec<Pcm16Frame>, ConversionError> {
        if self.finished {
            return Err(ConversionError::AlreadyFinished);
        }
        if !self.channel_tail.is_empty() {
            return Err(ConversionError::IncompleteChannelFrame);
        }
        self.finished = true;

        let mut frames = Vec::new();
        self.emit_available(true, &mut frames);
        self.trim_source();
        if !self.frame.is_empty() {
            frames.push(self.take_frame());
        }
        Ok(frames)
    }

    fn push_mono(&mut self, value: f32) {
        self.mono.push(if value.is_finite() { value.clamp(-1.0, 1.0) } else { 0.0 });
        self.total_input += 1;
    }

    fn emit_available(&mut self, finalizing: bool, frames: &mut Vec<Pcm16Frame>) {
        let target_count = self.total_input * u64::from(STREAM_RATE) / u64::from(self.source_rate);

        loop {
            if self.next_output >= target_count {
                break;
            }
            let position = self.next_output * u64::from(self.source_rate);
            let index = position / u64::from(STREAM_RATE);
            let fraction = position % u64::from(STREAM_RATE);
            if index >= self.total_input {
                break;
            }
            if !finalizing && fraction != 0 && index + 1 >= self.total_input {
                break;
            }

            let current = self.source_sample(index);
            let next = if index + 1 < self.total_input { self.source_sample(index + 1) } else { current };
            let value = current + (next - current) * (fraction as f32 / STREAM_RATE as f32);
            self.push_output(value, frames);
            self.next_output += 1;
        }
    }

    fn source_sample(&self, index: u64) -> f32 {
        self.mono[(index - self.mono_base) as usize]
    }

    fn push_output(&mut self, value: f32, frames: &mut Vec<Pcm16Frame>) {
        let value = value.clamp(-1.0, 1.0);
        let sample = if value <= -1.0 { i16::MIN } else { (value * i16::MAX as f32).round() as i16 };
        self.frame.push(sample);
        self.frame_energy += f64::from(value) * f64::from(value);
        if self.frame.len() == FRAME_SAMPLES {
            frames.push(self.take_frame());
        }
    }

    fn take_frame(&mut self) -> Pcm16Frame {
        let count = self.frame.len();
        let samples = std::mem::replace(&mut self.frame, Vec::with_capacity(FRAME_SAMPLES));
        let level = (self.frame_energy / count as f64).sqrt() as f32;
        self.frame_energy = 0.0;
        Pcm16Frame { samples, level }
    }

    fn trim_source(&mut self) {
        let next_index = self.next_output * u64::from(self.source_rate) / u64::from(STREAM_RATE);
        let keep_from = next_index.min(self.total_input);
        let discard = keep_from.saturating_sub(self.mono_base) as usize;
        if discard == 0 {
            return;
        }
        let remaining = self.mono.len().saturating_sub(discard);
        self.mono.copy_within(discard.., 0);
        self.mono.truncate(remaining);
        self.mono_base = keep_from;
    }
}

fn downmix(frame: &[f32]) -> f32 {
    let sum = frame.iter().copied().filter(|sample| sample.is_finite()).sum::<f32>();
    sum / frame.len() as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn convert_in_chunks(rate: u32, channels: usize, input: &[f32], chunk_sizes: &[usize]) -> Vec<i16> {
        let mut converter = StreamingPcm16Converter::new(rate, channels).unwrap();
        let mut output = Vec::new();
        let mut offset = 0;
        let mut chunk = 0;
        while offset < input.len() {
            let end = (offset + chunk_sizes[chunk % chunk_sizes.len()]).min(input.len());
            for frame in converter.push_interleaved(&input[offset..end]).unwrap() {
                output.extend(frame.samples);
            }
            offset = end;
            chunk += 1;
        }
        for frame in converter.finish().unwrap() {
            output.extend(frame.samples);
        }
        output
    }

    fn direct_oracle(rate: u32, channels: usize, input: &[f32]) -> Vec<i16> {
        let mono: Vec<f32> = input.chunks_exact(channels).map(downmix).collect();
        let target_count = mono.len() as u64 * u64::from(STREAM_RATE) / u64::from(rate);
        (0..target_count)
            .map(|output_index| {
                let position = output_index * u64::from(rate);
                let index = (position / u64::from(STREAM_RATE)) as usize;
                let fraction = (position % u64::from(STREAM_RATE)) as f32 / STREAM_RATE as f32;
                let current = mono[index];
                let next = mono.get(index + 1).copied().unwrap_or(current);
                let value = current + (next - current) * fraction;
                if value <= -1.0 { i16::MIN } else { (value.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16 }
            })
            .collect()
    }

    #[test]
    fn common_rates_keep_the_same_samples_across_callback_boundaries() {
        for rate in [16_000, 24_000, 48_000] {
            let input: Vec<_> = (0..rate).map(|i| ((i % 1000) as f32 / 1000.0) * 1.8 - 0.9).collect();
            let whole = convert_in_chunks(rate, 1, &input, &[input.len()]);
            let split = convert_in_chunks(rate, 1, &input, &[1, 17, 3, 509, 64, 11]);
            assert_eq!(whole, split);
            assert_eq!(whole.len(), STREAM_RATE as usize);
        }
    }

    #[test]
    fn short_and_partial_tails_match_a_continuous_resampling_oracle() {
        for rate in [16_000, 24_000, 48_000] {
            for input_frames in [1, 2, 3, 319, 320, 321, 1_003] {
                let input: Vec<_> = (0..input_frames).map(|i| ((i % 19) as f32 - 9.0) / 10.0).collect();
                let expected = direct_oracle(rate, 1, &input);
                let actual = convert_in_chunks(rate, 1, &input, &[1, 7, 2, 31, 3]);
                assert_eq!(actual, expected, "rate={rate}, input_frames={input_frames}");
            }
        }
    }

    #[test]
    fn interleaved_channels_remain_aligned_when_callbacks_split_a_channel_frame() {
        let input = [0.2, 0.6, 0.4, 0.8, -0.2, 0.2, 0.0, 0.0];
        let output = convert_in_chunks(16_000, 2, &input, &[1, 2, 1, 3]);
        let expected = [0.4_f32, 0.6, 0.0, 0.0]
            .into_iter()
            .map(|value| (value * i16::MAX as f32).round() as i16)
            .collect::<Vec<_>>();
        assert_eq!(output, expected);
    }

    #[test]
    fn frames_are_small_pcm16_without_a_container_header_and_report_level() {
        let mut converter = StreamingPcm16Converter::new(16_000, 1).unwrap();
        let frames = converter.push_interleaved(&vec![0.5; FRAME_SAMPLES]).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].samples.len(), FRAME_SAMPLES);
        assert!((frames[0].level - 0.5).abs() < 0.001);
        assert_eq!(&frames[0].bytes_le()[..2], &16_384_i16.to_le_bytes());
    }

    #[test]
    fn rejects_incomplete_channels_and_use_after_finish() {
        let mut converter = StreamingPcm16Converter::new(16_000, 2).unwrap();
        converter.push_interleaved(&[0.2]).unwrap();
        assert_eq!(converter.finish(), Err(ConversionError::IncompleteChannelFrame));

        let mut converter = StreamingPcm16Converter::new(16_000, 1).unwrap();
        converter.push_interleaved(&[0.2]).unwrap();
        converter.finish().unwrap();
        assert_eq!(converter.push_interleaved(&[0.2]), Err(ConversionError::AlreadyFinished));
    }
}
