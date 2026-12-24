// What a person reads when the model on their own computer did not help: what
// happened, then what to do. Checks on the device never depend on it.
export const LOCAL_PROBLEMS = ["offline", "missing", "not_ready", "slow", "format"] as const;
export type LocalProblem = (typeof LOCAL_PROBLEMS)[number];

export const LOCAL_PROBLEM_MESSAGES: Record<LocalProblem, string> = {
  offline: "Your local model isn't running. Start Ollama or LM Studio, then try again.",
  missing: "This model isn't on your local server. Download it there, or choose another one in Settings.",
  not_ready: "Your local model couldn't answer. Load it in Ollama or LM Studio, then try again.",
  slow: "Your local model took too long. Try again now that it is loaded, or choose a smaller model.",
  format: "Your local model answered in a format gloss can't read. Choose another local model in Settings.",
};
