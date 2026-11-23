export interface LearningJournalImportResult {
  imported: number;
  alreadyPresent: number;
}

export function learningJournalExportMessage(path: string): string {
  return `Saved to ${path}.`;
}

export function learningJournalImportMessage(result: LearningJournalImportResult): string {
  return result.imported > 0
    ? "This learning history was added to this computer."
    : "This learning history is already on this computer.";
}

export function learningJournalImportFailureMessage(_error: unknown): string {
  return "That file could not be imported, so your learning history was not changed.";
}

export function learningJournalExportFailureMessage(_error: unknown): string {
  return "Your learning history could not be saved. Try again.";
}
