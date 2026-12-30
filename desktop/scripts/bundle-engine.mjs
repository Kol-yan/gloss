import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageLlamaRuntime } from "./stage-llama-runtime.mjs";

const nodeVersion = "v26.12.1";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const repoDir = path.resolve(desktopDir, "..");
const outputDir = path.join(desktopDir, "src-tauri", "engine");
const standaloneDir = path.join(repoDir, ".next", "standalone");

const target = resolveTarget(process.env.TAURI_ENV_TARGET_TRIPLE);
const hostPlatform = process.platform === "win32" ? "win" : process.platform;
if (target.platform !== hostPlatform || target.arch !== process.arch) {
  throw new Error(`Build the embedded engine on its native target (${target.platform}-${target.arch}).`);
}

const serverEntry = path.join(standaloneDir, "server.js");
if (!(await exists(serverEntry))) {
  throw new Error("The Next.js standalone server is missing. Build the root app before staging the desktop engine.");
}

// One untraceable file path is enough for the build to copy the whole project, local files included.
const expected = new Set([".next", "db", "node_modules", "package.json", "public", "server.js"]);
const extra = (await readdir(standaloneDir)).filter((name) => !expected.has(name));
if (extra.length > 0) {
  throw new Error(`The standalone server contains files that must not ship: ${extra.join(", ")}. Look for the whole project tracing warning in the build output.`);
}

await rm(outputDir, { recursive: true, force: true });
const runtimeDir = path.join(outputDir, "runtime");
const stagedServerDir = path.join(outputDir, "server");
await mkdir(runtimeDir, { recursive: true });
await cp(standaloneDir, stagedServerDir, { recursive: true });
await cp(path.join(repoDir, ".next", "static"), path.join(stagedServerDir, ".next", "static"), { recursive: true });
await cp(path.join(repoDir, "public"), path.join(stagedServerDir, "public"), { recursive: true });
for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  await copyFile(path.join(repoDir, notice), path.join(outputDir, notice));
}
await cp(path.join(repoDir, "licenses", "sharp-libvips"), path.join(outputDir, "licenses", "sharp-libvips"), { recursive: true });
await stageNodeRuntime(runtimeDir, target);
const llamaServer = await stageLlamaRuntime(runtimeDir, target, {
  archivePath: process.env.GLOSSY_LLAMA_ARCHIVE_PATH,
});
if (llamaServer) {
  await copyFile(path.join(repoDir, "licenses", "llama.cpp", "LICENSE"), path.join(path.dirname(llamaServer), "LICENSE"));
}
if (target.platform === "darwin") await signMacRuntime(runtimeDir, stagedServerDir, llamaServer);
await writeFile(path.join(outputDir, "engine-version.txt"), `${nodeVersion}\n${await hashTree(stagedServerDir)}\n`, "utf8");

const stagedRuntimes = llamaServer ? "Node and llama.cpp b13368" : "Node";
console.log(`Staged ${stagedRuntimes} and the standalone server for ${target.platform}-${target.arch}.`);

function resolveTarget(triple) {
  if (triple?.includes("universal-apple-darwin")) {
    throw new Error("The embedded Node and sharp runtime are architecture-specific; build one native macOS target at a time.");
  }
  if (triple) {
    const parts = triple.split("-");
    const architecture = parts[0];
    const platform = triple.includes("apple-darwin") ? "darwin"
      : triple.includes("windows") ? "win"
        : triple.includes("linux") ? "linux" : null;
    const arch = architecture === "aarch64" ? "arm64"
      : architecture === "x86_64" ? "x64" : null;
    if (platform && arch) return { platform, arch };
    throw new Error(`Unsupported embedded-engine target: ${triple}`);
  }
  const platform = process.platform === "win32" ? "win" : process.platform;
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
  if (!arch || !["darwin", "win", "linux"].includes(platform)) {
    throw new Error(`Unsupported embedded-engine host: ${process.platform}-${process.arch}`);
  }
  return { platform, arch };
}

async function stageNodeRuntime(runtimeDir, { platform, arch }) {
  const archiveExtension = platform === "win" ? "zip" : "tar.xz";
  const archiveName = `node-${nodeVersion}-${platform}-${arch}.${archiveExtension}`;
  const releaseBase = `https://nodejs.org/dist/${nodeVersion}`;
  const checksumsResponse = await fetch(`${releaseBase}/SHASUMS256.txt`);
  if (!checksumsResponse.ok) throw new Error(`Could not read the official Node checksum list (${checksumsResponse.status}).`);
  const checksumLine = (await checksumsResponse.text()).split("\n").find((line) => line.trim().endsWith(archiveName));
  const expected = checksumLine?.trim().split(/\s+/)[0];
  if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) throw new Error(`The official checksum list has no entry for ${archiveName}.`);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "gloss-engine-"));
  try {
    const archivePath = path.join(tempDir, archiveName);
    const archiveResponse = await fetch(`${releaseBase}/${archiveName}`);
    if (!archiveResponse.ok) throw new Error(`Could not download the official Node runtime (${archiveResponse.status}).`);
    const archive = Buffer.from(await archiveResponse.arrayBuffer());
    const actual = createHash("sha256").update(archive).digest("hex");
    if (actual.toLowerCase() !== expected.toLowerCase()) throw new Error("The Node runtime checksum does not match the official release list.");
    await writeFile(archivePath, archive);

    const unpackDir = path.join(tempDir, "unpacked");
    await mkdir(unpackDir);
    const unpack = spawnSync("tar", ["-xf", archivePath, "-C", unpackDir], { encoding: "utf8" });
    if (unpack.status !== 0) throw new Error(`Could not unpack the Node runtime: ${unpack.stderr || unpack.error?.message || "tar failed"}`);
    const distributionDir = path.join(unpackDir, `node-${nodeVersion}-${platform}-${arch}`);
    const runtimeSource = path.join(distributionDir, platform === "win" ? "node.exe" : "bin", ...(platform === "win" ? [] : ["node"]));
    const runtimeName = platform === "win" ? "node.exe" : "node";
    const runtimePath = path.join(runtimeDir, runtimeName);
    await copyFile(runtimeSource, runtimePath);
    await copyFile(path.join(distributionDir, "LICENSE"), path.join(runtimeDir, "LICENSE"));
    if (platform !== "win") await chmod(runtimePath, 0o755);

    if (platform === "win") {
      for (const name of await readdir(distributionDir)) {
        if (/^vcruntime\d+\.dll$/i.test(name)) await copyFile(path.join(distributionDir, name), path.join(runtimeDir, name));
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function signMacRuntime(runtimeDir, serverDir, llamaServer) {
  const identity = process.env.APPLE_SIGNING_IDENTITY || "Gloss Local Signing";
  const runtime = path.join(runtimeDir, "node");
  const stripped = spawnSync("strip", ["-S", "-x", runtime], { encoding: "utf8" });
  if (stripped.status !== 0) {
    throw new Error(`Could not remove debug symbols from the Node runtime: ${stripped.stderr || stripped.error?.message || "strip failed"}`);
  }
  const nativeModules = [
    ...await findNativeModules(serverDir),
    ...await findNativeModules(runtimeDir),
  ];
  const files = [...new Set([...nativeModules, runtime, ...(llamaServer ? [llamaServer] : [])])];
  for (const filePath of files) {
    const signed = spawnSync("codesign", ["--force", "--sign", identity, "--timestamp=none", filePath], {
      encoding: "utf8",
    });
    if (signed.status !== 0) {
      throw new Error(`Could not sign the embedded runtime with ${identity}: ${signed.stderr || signed.error?.message || "codesign failed"}`);
    }
  }
}

async function findNativeModules(root) {
  const rootPath = await realpath(root);
  const visited = new Set();
  const files = new Set();
  async function visit(directory) {
    const canonical = await realpath(directory);
    if ((canonical !== rootPath && !canonical.startsWith(`${rootPath}${path.sep}`)) || visited.has(canonical)) return;
    visited.add(canonical);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.isSymbolicLink()) {
        const target = await realpath(entryPath);
        if (!target.startsWith(`${rootPath}${path.sep}`)) continue;
        const metadata = await stat(target);
        if (metadata.isDirectory()) await visit(target);
        else if (metadata.isFile() && isNativeModule(target)) files.add(target);
      } else if (entry.isFile() && isNativeModule(entryPath)) {
        files.add(entryPath);
      }
    }
  }
  await visit(rootPath);
  return [...files].sort();
}

function isNativeModule(filePath) {
  return filePath.endsWith(".node") || filePath.endsWith(".dylib");
}

async function exists(filePath) {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hashTree(root) {
  const hash = createHash("sha256");
  async function visit(directory, relativeDirectory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name);
      const relativePath = path.posix.join(relativeDirectory, entry.name);
      hash.update(relativePath);
      if (entry.isDirectory()) {
        hash.update("directory");
        await visit(filePath, relativePath);
      } else if (entry.isSymbolicLink()) {
        hash.update("symlink");
        hash.update(await readlink(filePath));
      } else if (entry.isFile()) {
        hash.update("file");
        hash.update(await readFile(filePath));
      }
    }
  }
  await visit(root, "");
  return hash.digest("hex");
}
