import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/server/db";
import { MODEL_DISK_RESERVE_BYTES, type ModelArtifact } from "@/server/models/builtin/download";
import { modelFolderState, mountPoint, type ModelFolder } from "@/server/models/builtin/folder";
import { ModelFolders } from "@/server/models/builtin/move";
import type { ModelFolderState } from "@/shared/contracts";
import { fetchMock, installApp } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();

const artifact = (id: string, text: string): ModelArtifact => ({
  id, fileName: `${id}.gguf`, url: `https://models.example/${id}.gguf`, bytes: Buffer.byteLength(text),
  sha256: createHash("sha256").update(text).digest("hex"),
});
const TEXT = "weights of the first model ".repeat(400);
const OTHER = "weights of the second model ".repeat(300);
const first = artifact("first", TEXT);
const second = artifact("second", OTHER);
const nameOf = (model: ModelArtifact) => `${model.id}-${model.sha256}-${model.fileName}`;

let root = "";
let disk = "";
let old = "";
let away: Set<string>;
let release: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
let free: number;

// Stands in for a new start of the engine: the same database, no memory.
function start(): ModelFolders {
  return new ModelFolders({
    databasePath: join(root, "data", "gloss.db"), models: [first, second], releaseModel: (id) => release(id),
    state: async (folder: ModelFolder): Promise<ModelFolderState> =>
      [...away].some((path) => folder.path.startsWith(path)) ? "disconnected" : modelFolderState(folder),
    freeBytes: async () => free,
  });
}

beforeEach(async () => {
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'builtin_model_folder%'").run();
  root = await realpath(await mkdtemp(join(tmpdir(), "gloss-folder-")));
  disk = join(root, "disk");
  old = join(root, "data", "models");
  await mkdir(disk);
  await mkdir(old, { recursive: true });
  away = new Set();
  release = vi.fn(async () => {});
  free = 100e9;
});
afterEach(async () => {
  await chmod(disk, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function proposed(folders: ModelFolders, path = disk) {
  await folders.propose(path);
  const change = await folders.change();
  expect(change).toMatchObject({ state: "proposed" });
  return change!;
}

describe("the folder of the downloaded models", () => {
  it("copies, checks, switches and only then removes the old files", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    await writeFile(join(old, `${nameOf(second)}.part`), OTHER.slice(0, 500));
    await writeFile(join(old, "notes.txt"), "mine");
    const folders = start();
    const source = folders.store();
    let checkedDuringMove: string | null = null;
    release.mockImplementation(async (id) => {
      // Already switched, and the old file is still in place.
      expect(folders.current().path).toBe(disk);
      if (id === first.id) checkedDuringMove = await source.verifiedPath(first);
    });

    const change = await proposed(folders);
    expect(change).toMatchObject({ models: 2, totalBytes: first.bytes + 500, path: disk });
    expect(folders.current().path).toBe(old);
    expect(folders.start(change.id)).toBe(true);
    expect(folders.start(change.id)).toBe(false);
    expect(source.start(second)).toBe(false);
    expect(await source.remove(first)).toBe("busy");
    expect(await source.verifiedPath(first)).toBe(join(old, nameOf(first)));
    await folders.settled();

    expect(checkedDuringMove).toBe(join(old, nameOf(first)));
    expect(await folders.change()).toBeNull();
    expect((await readdir(disk)).sort()).toEqual([nameOf(first), `${nameOf(second)}.part`].sort());
    expect(await readdir(old)).toEqual(["notes.txt"]);
    expect(await folders.store().status(first)).toMatchObject({ state: "ready" });
    expect(await folders.store().status(second)).toEqual({ state: "paused", bytes: 500 });
    // The choice is in the database, not in memory.
    expect(start().current()).toMatchObject({ path: disk, isDefault: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("continues a running download in the new folder", async () => {
    let finish = () => {};
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(Buffer.from(TEXT.slice(0, 700)));
        init.signal?.addEventListener("abort", () => stream.error(new Error("aborted")));
      },
    }))).mockImplementationOnce(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("range")).toBe("bytes=700-");
      await new Promise<void>((done) => { finish = done; });
      return new Response(TEXT.slice(700), {
        status: 206, headers: { "content-range": `bytes 700-${first.bytes - 1}/${first.bytes}` },
      });
    });
    const folders = start();
    folders.store().start(first);
    await vi.waitFor(async () => expect(await folders.store().status(first)).toEqual({ state: "downloading", bytes: 700 }));
    const change = await proposed(folders);
    folders.start(change.id);
    await folders.settled();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    finish();
    await vi.waitFor(async () => expect((await folders.store().status(first)).state).toBe("ready"));
    expect(await readFile(join(disk, nameOf(first)), "utf8")).toBe(TEXT);
    expect(await readdir(old)).toEqual([]);
  });

  it("changes at once without models, and makes a folder of its own among other files", async () => {
    await writeFile(join(disk, "photo.jpg"), "mine");
    const folders = start();
    await folders.propose(disk);
    expect(await folders.change()).toBeNull();
    expect(folders.current().path).toBe(join(disk, "gloss models"));
    expect((await readdir(disk)).sort()).toEqual(["gloss models", "photo.jpg"]);
    // Choosing the same place again finds the same folder.
    await folders.propose(disk);
    expect(folders.current().path).toBe(join(disk, "gloss models"));
    await folders.propose(null);
    expect(folders.current()).toMatchObject({ path: old, isDefault: true });
  });

  it("uses right files that are already there, whatever lies beside them, and checks them first", async () => {
    await writeFile(join(disk, nameOf(first)), TEXT);
    await writeFile(join(disk, `._${nameOf(second)}`), "exFAT companion");
    const folders = start();
    await folders.propose(disk);
    expect(folders.current().path).toBe(disk);
    expect(await folders.store().status(second)).toEqual({ state: "missing", bytes: 0 });
    expect(await folders.store().verifiedPath(first)).toBe(join(disk, nameOf(first)));

    await writeFile(join(disk, nameOf(second)), "x".repeat(second.bytes));
    expect(await folders.store().verifiedPath(second)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not copy a model the new folder has", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    await writeFile(join(disk, nameOf(first)), TEXT);
    const before = (await stat(join(disk, nameOf(first)))).ino;
    free = 0;
    const folders = start();
    folders.start((await proposed(folders)).id);
    await folders.settled();
    expect((await stat(join(disk, nameOf(first)))).ino).toBe(before);
    expect(await readdir(old)).toEqual([]);
  });

  it("keeps the old folder when a copy does not match, and moves on a second try", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    const folders = start();
    const change = await proposed(folders);
    const target = folders.store({ path: disk, volumeName: "", isDefault: false });
    const receive = target.receive.bind(target);
    vi.spyOn(target, "receive").mockImplementationOnce((model, from, options) => receive(model, from, {
      ...options,
      onCheck: () => {
        options.onCheck();
        writeFileSync(join(disk, `${nameOf(first)}.moving`), "y".repeat(first.bytes));
      },
    }));
    folders.start(change.id);
    await folders.settled();
    expect(await folders.change()).toMatchObject({ state: "failed", error: "integrity" });
    expect(folders.current().path).toBe(old);
    expect(await readdir(disk)).toEqual([]);
    expect(await folders.store().verifiedPath(first)).toBe(join(old, nameOf(first)));
    expect(folders.start(change.id)).toBe(true);
    await folders.settled();
    expect(folders.current().path).toBe(disk);
  });

  it("loses nothing when the new disk goes away in the middle, and creates nothing in its place", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    await writeFile(join(disk, "photo.jpg"), "mine");
    const folders = start();
    const change = await proposed(folders);
    const unplugged = join(root, "unplugged");
    await rename(disk, unplugged);
    away.add(disk);
    folders.start(change.id);
    await folders.settled();
    expect(await folders.change()).toMatchObject({ state: "failed", error: "disconnected" });
    await expect(stat(disk)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await folders.store().verifiedPath(first)).toBe(join(old, nameOf(first)));
    await rename(unplugged, disk);
    away.clear();
    folders.start(change.id);
    await folders.settled();
    expect(folders.current().path).toBe(join(disk, "gloss models"));
  });

  it("does not create or download anything while the chosen disk is away, and works when it is back", async () => {
    await writeFile(join(disk, nameOf(first)), TEXT);
    const folders = start();
    await folders.propose(disk);
    await folders.store().verifiedPath(first);
    const unplugged = join(root, "unplugged");
    await rename(disk, unplugged);
    away.add(disk);
    expect(await folders.currentState()).toBe("disconnected");
    expect(await folders.store().status(first)).toEqual({ state: "unavailable", bytes: 0 });
    expect(await folders.store().verifiedPath(first)).toBeNull();
    expect(await folders.freeSpace()).toBeNull();
    await expect(folders.store().remove(first)).rejects.toThrow();
    folders.store().start(second);
    await vi.waitFor(() => expect(folders.store().downloading).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(stat(disk)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(old)).toEqual([]);

    await rename(unplugged, disk);
    away.clear();
    expect(await folders.store().verifiedPath(first)).toBe(join(disk, nameOf(first)));
    expect(await folders.store().status(second)).toEqual({ state: "missing", bytes: 0 });
  });

  it("takes back only its own copies when the person cancels", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    await writeFile(join(old, nameOf(second)), OTHER);
    await writeFile(join(disk, "photo.jpg"), "mine");
    const folders = start();
    const change = await proposed(folders);
    const inside = join(disk, "gloss models");
    const target = folders.store({ path: inside, volumeName: "", isDefault: false });
    const receive = target.receive.bind(target);
    let cancelled: Promise<boolean> | undefined;
    vi.spyOn(target, "receive").mockImplementation(async (model, from, options) => {
      if (model.id === second.id) cancelled = folders.cancel(change.id);
      return receive(model, from, options);
    });
    folders.start(change.id);
    await folders.settled();
    expect(await cancelled).toBe(true);
    expect(await folders.change()).toBeNull();
    expect(await readdir(disk)).toEqual(["photo.jpg"]);
    expect(await folders.store().verifiedPath(first)).toBe(join(old, nameOf(first)));
    expect(await folders.store().verifiedPath(second)).toBe(join(old, nameOf(second)));
  });

  it("knows after a new start that a move was cut off", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    const folders = start();
    const change = await proposed(folders);
    const row = getDb().prepare("SELECT value FROM settings WHERE key = 'builtin_model_folder_change'").get();
    getDb().prepare("UPDATE settings SET value = ? WHERE key = 'builtin_model_folder_change'")
      .run(JSON.stringify({ ...JSON.parse(String(row!.value)), state: "moving" }));
    await writeFile(join(disk, `${nameOf(first)}.moving`), TEXT.slice(0, 100));

    const restarted = start();
    restarted.resume();
    await restarted.settled();
    expect(await restarted.change()).toMatchObject({ id: change.id, state: "failed", error: "interrupted" });
    expect(await readdir(disk)).toEqual([]);
    expect(await restarted.store().verifiedPath(first)).toBe(join(old, nameOf(first)));
    restarted.start(change.id);
    await restarted.settled();
    expect(await readdir(disk)).toEqual([nameOf(first)]);
  });

  it("removes the old files later when their disk was away at the switch", async () => {
    const folders = start();
    old = join(root, "old disk");
    await mkdir(old);
    await folders.propose(old);
    await writeFile(join(old, nameOf(first)), TEXT);
    release.mockImplementationOnce(async () => { away.add(old); });
    folders.start((await proposed(folders)).id);
    await folders.settled();
    expect(folders.current().path).toBe(disk);
    expect(await folders.change()).toBeNull();
    expect(await readdir(old)).toEqual([nameOf(first)]);

    const restarted = start();
    restarted.resume();
    await restarted.settled();
    expect(await readdir(old)).toEqual([nameOf(first)]);
    // Work left for later does not stand in the way of a new choice.
    restarted.resume();
    await restarted.propose(disk);
    expect(await readdir(old)).toEqual([nameOf(first)]);
  });

  it("never pays for a damaged copy with the good old file", async () => {
    const folders = start();
    old = join(root, "old disk");
    await mkdir(old);
    await folders.propose(old);
    await writeFile(join(old, nameOf(first)), TEXT);
    release.mockImplementationOnce(async () => { away.add(old); });
    folders.start((await proposed(folders)).id);
    await folders.settled();
    away.clear();
    const restarted = start();
    // A damaged copy never costs the good old file.
    await writeFile(join(disk, nameOf(first)), "z".repeat(first.bytes));
    restarted.resume();
    await restarted.settled();
    expect(await readdir(old)).toEqual([nameOf(first)]);
  });

  it("refuses a full or read-only place before anything moves", async () => {
    await writeFile(join(old, nameOf(first)), TEXT);
    const folders = start();
    free = MODEL_DISK_RESERVE_BYTES;
    await expect(folders.propose(disk)).rejects.toMatchObject({ code: "not-enough-space" });
    free = 100e9;
    await chmod(disk, 0o500);
    await expect(folders.propose(disk)).rejects.toMatchObject({ code: "no-access" });
    expect(await folders.change()).toBeNull();
    expect(folders.current().path).toBe(old);
    expect(await readdir(disk)).toEqual([]);
  });

  it("tells a mounted disk from a folder left under its name", async () => {
    const mount = join("/Volumes", "Disk");
    expect(mountPoint(join(mount, "gloss models"))).toBe(mount);
    // The suite's temporary directory may itself live on a mounted volume.
    expect(mountPoint(join("/", "data", "gloss models"))).toBeNull();
    const folder = { path: join(mount, "gloss models"), volumeName: "Disk", isDefault: false };
    expect(await modelFolderState(folder, async () => false)).toBe("disconnected");
    expect(await modelFolderState(folder, async () => true)).toBe("missing");
    expect(await modelFolderState({ ...folder, path: join(root, "gone") })).toBe("missing");
    expect(await modelFolderState({ path: join(root, "gone"), volumeName: "", isDefault: true })).toBe("ready");
    expect(dirname(old)).toBe(join(root, "data"));
  });
});
