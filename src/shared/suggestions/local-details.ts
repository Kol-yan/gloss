// Also displayed by clients that predate the optional details request.
export const LOCAL_CORRECTION_REASON = "Corrects the wording in this sentence.";

export type LocalDetailsText = { original: string; corrected: string };

export function localDetailsText(view: {
  source?: string | null;
  reason?: string | null;
  original?: string | null;
  replacement?: string | null;
  sentenceOriginal?: string | null;
  sentenceCorrected?: string | null;
  contextBefore?: string | null;
  contextAfter?: string | null;
  checking?: boolean | null;
}): LocalDetailsText | null {
  if (view.source !== "ai" || view.checking || view.reason !== LOCAL_CORRECTION_REASON) return null;
  const before = view.contextBefore ?? "";
  const after = view.contextAfter ?? "";
  const original = (view.sentenceOriginal ?? before + (view.original ?? "") + after).trim();
  const corrected = (view.sentenceCorrected ?? before + (view.replacement ?? "") + after).trim();
  return original && corrected && original !== corrected ? { original, corrected } : null;
}
