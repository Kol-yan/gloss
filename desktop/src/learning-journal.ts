export interface LearningJournalImportResult {
  imported: number;
  alreadyPresent: number;
}

// One short line: the person picked the folder in the save dialog, so the
// file name is enough.
export function learningJournalExportMessage(path: string): string {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  return `Saved as ${name}.`;
}

export function learningJournalImportMessage(result: LearningJournalImportResult): string {
  return result.imported > 0
    ? "This learning history was added to this computer."
    : "This learning history is already on this computer.";
}

export function learningJournalImportFailureMessage(_error: unknown): string {
  return "That file could not be imported. Nothing changed.";
}

export function learningJournalExportFailureMessage(_error: unknown): string {
  return "Your learning history could not be saved. Try again.";
}
