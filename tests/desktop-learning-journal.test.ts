import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  learningJournalExportMessage,
  learningJournalImportFailureMessage,
  learningJournalImportMessage,
} from "../desktop/src/learning-journal";

function source(path: string): string {
  return readFileSync(path, "utf8");
}

describe("learning history in desktop Settings", () => {
  it("X.1 offers export and import in a Learning history group", () => {
    const html = source("desktop/settings.html");
    expect(html).toContain("Learning history");
    expect(html).toContain('id="export-learning-journal"');
    expect(html).toContain('id="import-learning-journal"');
    expect(html).toContain('id="learning-journal-status"');
  });

  it("X.2 saves the engine export and reports its selected location", () => {
    const settings = source("desktop/src/settings.ts");
    const commands = source("desktop/src-tauri/src/commands.rs");
    const api = source("desktop/src-tauri/src/api.rs");
    const app = source("desktop/src-tauri/src/lib.rs");
    expect(settings).toContain('"export_learning_journal"');
    expect(commands).toContain("export_learning_journal");
    expect(app).toContain("commands::export_learning_journal");
    expect(api).toContain("CONTENT_DISPOSITION");
    expect(learningJournalExportMessage("Downloads/gloss-learning-2026-11-23.json"))
      .toBe("Saved to Downloads/gloss-learning-2026-11-23.json.");
  });

  it("X.3 explains the merge before import and describes the result plainly", () => {
    const html = source("desktop/settings.html");
    const settings = source("desktop/src/settings.ts");
    expect(html).toContain("The file adds new words, progress and practice to this history; existing history stays.");
    expect(settings).toContain('"import_learning_journal"');
    expect(settings).toContain("learning-import-confirm");
    expect(learningJournalImportMessage({ imported: 3, alreadyPresent: 0 }))
      .toBe("This learning history was added to this computer.");
    expect(learningJournalImportMessage({ imported: 0, alreadyPresent: 3 }))
      .toBe("This learning history is already on this computer.");
  });

  it("X.4 gives one safe sentence for broken files and hides raw failures", () => {
    const settings = source("desktop/src/settings.ts");
    expect(settings).toContain("learningJournalImportFailureMessage");
    expect(learningJournalImportFailureMessage(new Error("private parser details")))
      .toBe("That file could not be imported, so your learning history was not changed.");
    expect(learningJournalImportFailureMessage("provider secret or stack trace"))
      .toBe("That file could not be imported, so your learning history was not changed.");
  });
});
