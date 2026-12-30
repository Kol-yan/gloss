import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const release = "b13368";
const archiveName = "llama-b13368-bin-macos-arm64.tar.gz";
const archiveUrl = `https://github.com/ggml-org/llama.cpp/releases/download/${release}/${archiveName}`;
// SHA-256 from the official llama.cpp release attestation 82175942.
const archiveSha256 = "615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c";
const distributionDirectory = `llama-${release}`;
// These are llama-server's transitive @rpath dependencies in b13368. The
// archive's Mach-O files resolve them beside the executable through @loader_path.
const runtimeLibraries = [
  "libllama-server-impl.dylib",
  "libllama-common.1.dylib",
  "libmtmd.1.dylib",
  "libllama.1.dylib",
  "libggml.1.dylib",
  "libggml-cpu.1.dylib",
  "libggml-blas.1.dylib",
  "libggml-metal.1.dylib",
  "libggml-rpc.1.dylib",
  "libggml-base.1.dylib",
];

export async function stageLlamaRuntime(runtimeDirectory, target, { archivePath } = {}) {
  if (target.platform !== "darwin" || target.arch !== "arm64") return null;

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "gloss-llama-"));
  try {
    const archive = path.join(temporaryDirectory, archiveName);
    const archiveBytes = archivePath
      ? await readPinnedArchive(archivePath)
      : await downloadPinnedArchive();
    verifyArchiveDigest(archiveBytes);
    await writeFile(archive, archiveBytes);

    const entries = listArchive(archive);
    validateArchiveEntries(entries);
    const unpackedDirectory = path.join(temporaryDirectory, "unpacked");
    await mkdir(unpackedDirectory);
    runTar(["-xzf", archive, "-C", unpackedDirectory, "--no-same-owner"], "Could not unpack the llama.cpp runtime");

    const sourceDirectory = path.join(unpackedDirectory, distributionDirectory);
    const destinationDirectory = path.join(runtimeDirectory, "llama");
    await rm(destinationDirectory, { recursive: true, force: true });
    await mkdir(destinationDirectory, { recursive: true });

    for (const name of ["llama-server", ...runtimeLibraries]) {
      const source = await containedRegularFile(sourceDirectory, name);
      const destination = path.join(destinationDirectory, name);
      await copyFile(source, destination);
      if (name === "llama-server") await chmod(destination, 0o755);
    }

    return path.join(destinationDirectory, "llama-server");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function readPinnedArchive(archivePath) {
  return readFile(archivePath);
}

async function downloadPinnedArchive() {
  const response = await fetch(archiveUrl);
  if (!response.ok) {
    throw new Error(`Could not download the official llama.cpp runtime (${response.status}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function verifyArchiveDigest(archive) {
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== archiveSha256) {
    throw new Error(`The ${archiveName} archive checksum does not match its pinned official digest.`);
  }
}

function listArchive(archive) {
  const result = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Could not inspect the llama.cpp runtime archive: ${result.stderr || result.error?.message || "tar failed"}`);
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function validateArchiveEntries(entries) {
  const expectedRoot = `${distributionDirectory}/`;
  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.split("/").includes("..") || !normalized.startsWith(expectedRoot)) {
      throw new Error("The llama.cpp runtime archive contains an unexpected path.");
    }
  }
  const required = ["llama-server", ...runtimeLibraries].map((name) => `${distributionDirectory}/${name}`);
  const listed = new Set(entries.map((entry) => entry.replace(/\\/g, "/")));
  const missing = required.filter((name) => !listed.has(name));
  if (missing.length > 0) {
    throw new Error(`The llama.cpp runtime archive is missing required files: ${missing.join(", ")}.`);
  }
}

async function containedRegularFile(root, name) {
  const canonicalRoot = await realpath(root);
  const candidate = await realpath(path.join(root, name));
  if (!candidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new Error(`The llama.cpp runtime archive has an unsafe link for ${name}.`);
  }
  if (!(await stat(candidate)).isFile()) {
    throw new Error(`The llama.cpp runtime archive has no regular file for ${name}.`);
  }
  return candidate;
}

function runTar(args, description) {
  const result = spawnSync("tar", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${description}: ${result.stderr || result.error?.message || "tar failed"}`);
  }
}
