import { mkdtemp, readFile, readdir, realpath, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createZip, type ZipEntry } from "../../scripts/extension-package";
import { buildExtensionPackage } from "./build";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export async function collectFiles(directory: string, relative = ""): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  for (const entry of (await readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) entries.push(...await collectFiles(directory, child));
    else if (entry.isFile()) {
      const data = await readFile(path.join(directory, child));
      entries.push({ path: child, data });
    }
  }
  return entries;
}

async function assertOutsideWorktrees(target: string): Promise<void> {
  let cursor = path.resolve(target);
  while (true) {
    if (existsSync(path.join(cursor, ".git"))) throw new Error(`Extension output must be outside a Git worktree: ${target}`);
    const parent = path.dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

async function canonicalZipPath(target: string): Promise<string> {
  const absolute = path.resolve(target);
  const parent = await realpath(path.dirname(absolute));
  const canonical = path.join(parent, path.basename(absolute));
  await assertOutsideWorktrees(canonical);
  return canonical;
}

export async function writeExtensionZip({ storeListing = false }: { storeListing?: boolean } = {}): Promise<string> {
  const configuredPackage = process.env.GLOSS_EXTENSION_PACKAGE_OUT;
  const packageDirectory = configuredPackage
    ? path.resolve(configuredPackage)
    : await mkdtemp(path.join(tmpdir(), "gloss-extension-zip-source-"));
  const cleanupPackage = !configuredPackage;
  let zipPath: string | undefined;
  try {
    await buildExtensionPackage({ outputDirectory: packageDirectory, storeListing });
    const manifest = JSON.parse(await readFile(path.join(packageDirectory, "manifest.json"), "utf8")) as { version: string };
    const configuredZip = process.env.GLOSS_EXTENSION_ZIP_OUT;
    zipPath = await canonicalZipPath(configuredZip ?? path.join(tmpdir(), `gloss-extension-${storeListing ? "store-" : ""}${manifest.version}-${randomUUID()}.zip`));
    if (zipPath === ROOT || path.relative(ROOT, zipPath).startsWith(`..${path.sep}`) === false) {
      throw new Error("Extension zip output must be outside the repository worktree.");
    }
    await assertOutsideWorktrees(zipPath);
    if (existsSync(zipPath)) throw new Error(`Extension zip output already exists: ${zipPath}`);
    const entries = await collectFiles(packageDirectory);
    await writeFile(zipPath, createZip(entries), { flag: "wx" });
    return zipPath;
  } finally {
    if (cleanupPackage) await rm(packageDirectory, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  writeExtensionZip({ storeListing: process.argv.includes("--store") }).then(
    (file) => process.stdout.write(`Extension zip: ${file}\n`),
    (error: unknown) => {
      process.stderr.write(`Extension zip failed: ${error instanceof Error ? error.message : "unavailable"}\n`);
      process.exitCode = 1;
    },
  );
}
