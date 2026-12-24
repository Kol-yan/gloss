import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const markdownFiles = ["README.md", "ARCHITECTURE.md", "SELF_HOSTING.md", "CONTRIBUTING.md", "SECURITY.md"];
const docsRoot = path.join(root, "docs");
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const errors = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(absolute);
    else if (entry.isFile() && entry.name.endsWith(".md")) markdownFiles.push(path.relative(root, absolute));
  }
}

walk(docsRoot);

function headingAnchors(source) {
  const anchors = new Set();
  const counts = new Map();
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const slug = match[1]
      .replace(/`([^`]*)`/g, "$1")
      .replace(/<[^>]*>/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, "")
      .trim()
      .replace(/\s+/g, "-");
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return anchors;
}

function checkLinks(file, source) {
  const pattern = /!?\[[^\]]*\]\((<[^>]+>|[^)]+)\)/g;
  for (const match of source.matchAll(pattern)) {
    let destination = match[1].trim();
    if (destination.startsWith("<") && destination.endsWith(">")) {
      destination = destination.slice(1, -1);
    } else {
      destination = destination.split(/\s+/, 1)[0];
    }
    if (!destination || /^[a-z][a-z0-9+.-]*:/i.test(destination) || destination.startsWith("//")) continue;

    const [rawPath, rawHash = ""] = destination.split("#", 2);
    let targetPath;
    try {
      targetPath = rawPath ? decodeURIComponent(rawPath) : file;
    } catch {
      errors.push(`${file}: invalid encoded link ${destination}`);
      continue;
    }
    const target = rawPath
      ? path.resolve(root, path.dirname(file), targetPath)
      : path.resolve(root, file);
    const relativeTarget = path.relative(root, target);
    if (relativeTarget.startsWith("..") || path.isAbsolute(relativeTarget)) {
      errors.push(`${file}: link escapes repository: ${destination}`);
      continue;
    }
    if (!existsSync(target)) {
      errors.push(`${file}: missing link target ${destination}`);
      continue;
    }
    if (rawHash) {
      let anchor;
      try {
        anchor = decodeURIComponent(rawHash).toLowerCase();
      } catch {
        errors.push(`${file}: invalid encoded anchor ${destination}`);
        continue;
      }
      if (path.extname(target).toLowerCase() === ".md") {
        const anchors = headingAnchors(readFileSync(target, "utf8"));
        if (!anchors.has(anchor)) errors.push(`${file}: missing anchor ${destination}`);
      }
    }
  }
}

function checkCommands(file, source) {
  const blocks = [...source.matchAll(/^```(bash|sh|shell)\s*\n([\s\S]*?)^```\s*$/gm)];
  for (const [index, block] of blocks.entries()) {
    const body = block[2];
    const syntax = spawnSync("bash", ["-n"], { input: body, encoding: "utf8" });
    if (syntax.status !== 0) errors.push(`${file}: shell block ${index + 1} is invalid: ${syntax.stderr.trim()}`);
  }
  checkReferences(file, source);
}

function checkReferences(file, commands) {
  const npmRun = /\bnpm\s+run\s+(?:--\s+)?([\w:.-]+)/g;
  for (const match of commands.matchAll(npmRun)) {
    if (!Object.hasOwn(packageJson.scripts ?? {}, match[1])) {
      errors.push(`${file}: npm run ${match[1]} is missing from package.json`);
    }
  }
  const npmShorthand = /\bnpm\s+(test|start|stop|restart|build|install|pack|publish|exec)\b/g;
  for (const match of commands.matchAll(npmShorthand)) {
    if (["install", "pack", "publish", "exec"].includes(match[1])) continue;
    if (!Object.hasOwn(packageJson.scripts ?? {}, match[1])) {
      errors.push(`${file}: npm ${match[1]} is missing from package.json`);
    }
  }
  const localScript = /\b(?:node|tsx)\s+(?:(?:--[^\s]+|-[a-zA-Z])\s+)*((?:\.{0,2}\/)?[\w./-]+\.(?:mjs|cjs|js|ts))(?=\s|$)/g;
  for (const match of commands.matchAll(localScript)) {
    const target = path.resolve(root, match[1]);
    if (existsSync(target)) continue;
    const relativeTarget = path.relative(root, target);
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const generatedByDocker = relativeTarget.startsWith("scripts/")
      && relativeTarget.endsWith(".mjs")
      && dockerfile.includes(`${path.basename(relativeTarget, ".mjs")}.ts`)
      && dockerfile.includes("/app/.runtime-scripts ./scripts");
    if (!generatedByDocker) errors.push(`${file}: command target is missing: ${match[1]}`);
  }
}

for (const file of markdownFiles) {
  const source = readFileSync(path.join(root, file), "utf8");
  checkLinks(file, source);
  checkCommands(file, source);
}

if (errors.length) {
  process.stderr.write(`${errors.map((error) => `ERROR ${error}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Checked ${markdownFiles.length} Markdown files: links and shell commands PASS.\n`);
}
