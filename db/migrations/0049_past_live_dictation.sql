-- Live dictation was reserved but never counted in Usage. Bring in the number
-- of past sessions only. One session made one reservation per ten seconds, and
-- its first block stands for it. The ledger holds neither the spoken seconds nor
-- the price, so both stay unknown. Hosted sessions always used Meta; for a
-- session on the person's own key the provider was not written down.
CREATE TEMP TABLE past_live_dictation AS
SELECT learner_id,
       substr(created_at, 1, 10) AS day,
       CASE funding_source WHEN 'hosted' THEN 'meta' ELSE 'unknown' END AS provider,
       CASE funding_source WHEN 'hosted' THEN 'muse-voice-transcribe-1.0' ELSE 'unknown' END AS model,
       COUNT(*) AS sessions,
       SUM(status = 'settled') AS answers
FROM usage_reservations
WHERE role = 'dictation_stream_asr' AND request_id LIKE 'speech-stream:%:block:0'
  -- Testing a live key reserved the same way. That is not a dictation.
  AND request_id NOT LIKE 'speech-stream:key-check-%'
GROUP BY 1, 2, 3, 4;

INSERT INTO model_usage_daily
  (learner_id, day, provider, task, requests, input_tokens, cache_read_tokens, output_tokens,
   audio_seconds, cost_micros, unpriced_requests, price_unknown, price_estimated)
SELECT learner_id, day, provider, 'dictation', sessions, 0, 0, 0, NULL, 0, sessions, 1, 0
FROM past_live_dictation WHERE true
ON CONFLICT (learner_id, day, provider, task) DO UPDATE SET
  requests = requests + excluded.requests,
  audio_seconds = NULL,
  unpriced_requests = unpriced_requests + excluded.unpriced_requests,
  price_unknown = 1;

INSERT INTO model_usage_role_daily
  (learner_id, day, provider, model, task, role, requests, answers, measured_responses,
   fallback_switches, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
   audio_seconds, audio_unknown_requests)
SELECT learner_id, day, provider, model, 'dictation', 'dictation_stream_asr', sessions, answers, 0,
       0, 0, 0, 0, 0, 0, sessions
FROM past_live_dictation;

DROP TABLE past_live_dictation;
