type VoiceDetails = Pick<SpeechSynthesisVoice, "lang" | "localService" | "default">;

// Selects a device-provided English voice. This function never starts speech.
export function selectLocalEnglishVoice<T extends VoiceDetails>(voices: readonly T[]): T | null {
  const english = voices.filter((candidate) => candidate.localService === true && /^en(?:-|$)/i.test(candidate.lang));
  const american = english.filter((candidate) => /^en-US(?:-|$)/i.test(candidate.lang));
  return american.find((candidate) => candidate.default) ?? american[0]
    ?? english.find((candidate) => candidate.default)
    ?? english[0] ?? null;
}
