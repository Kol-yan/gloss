// `npm run extension:source` writes what Mozilla asks for: the Firefox package
// and the source archive it was built from, with build instructions inside.
// `-- --verify` then builds the package again from that archive in an empty
// folder, as a reviewer does, and compares every byte.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createZip, type ZipEntry } from "../../scripts/extension-package";
import { buildExtensionPackage } from "./build";
import { collectFiles } from "./zip";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_OUTPUT = 64 * 1024 * 1024;
export const INSTRUCTIONS_FILE = "BUILD-FOR-REVIEW.md";

export function buildInstructions({ version, node, npm, build, commit }: { version: string; node: string; npm: string; build?: string; commit: string }): string {
  const number = build ? `GLOSS_BUILD=${build} ` : "";
  return `# Build the gloss Firefox package ${version}

This archive is the public repository https://github.com/Kol-yan/gloss at commit
${commit}, plus this file.

You need Node 26 (this package was built with Node ${node} and npm ${npm}), not
Node 24. Get it from https://nodejs.org/en/download. No other tool is needed, and
nothing is built on a website. Any recent Linux or macOS works.

Unpack the archive outside a Git repository and run in its folder:

\`\`\`bash
npm ci
${number}GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
\`\`\`

The package is in \`$HOME/gloss-extension-firefox\`. Compare it with the unpacked
submission:

\`\`\`bash
diff -r "$HOME/gloss-extension-firefox" <unpacked submission>
\`\`\`

There is no output when they are the same. Both \`$HOME/gloss-extension\` and
\`$HOME/gloss-extension-firefox\` must be empty or missing before the build.

- esbuild bundles \`background.js\`, \`writing-shared.js\` and \`lib/status-line.mjs\`
  without minifying them. All other scripts are copied as they are.
- \`harper_wasm_bg.wasm\` and the code around it are harper.js from npm, unmodified:
  https://github.com/automattic/harper. zod is from npm too:
  https://github.com/colinhacks/zod. \`package-lock.json\` fixes the versions.
- The build script is \`extension/packaging/build.ts\`.
`;
}

async function sourceEntries(): Promise<{ entries: ZipEntry[]; commit: string }> {
  const git = async (...args: string[]) => (await run("git", args, { cwd: ROOT, maxBuffer: MAX_OUTPUT })).stdout;
  if ((await git("status", "--porcelain")).trim()) throw new Error("Commit or remove your changes first: the archive must be one commit");
  const files = (await git("ls-files", "-z")).split("\0").filter(Boolean);
  return {
    commit: (await git("rev-parse", "HEAD")).trim(),
    entries: await Promise.all(files.map(async (file) => ({ path: file, data: await readFile(path.join(ROOT, file)) }))),
  };
}

async function verify(archive: string, packaged: Buffer, scratch: string): Promise<void> {
  const source = path.join(scratch, "source");
  const home = path.join(scratch, "home");
  await mkdir(home);
  await run("unzip", ["-q", archive, "-d", source], { maxBuffer: MAX_OUTPUT });
  const instructions = await readFile(path.join(source, INSTRUCTIONS_FILE), "utf8");
  const commands = /```bash\n(npm ci\n[^`]+)```/u.exec(instructions)?.[1];
  if (!commands) throw new Error("The archive has no build commands");
  // The commands a reviewer runs, with nothing of this build in the environment.
  const { PATH } = process.env;
  const cache = process.env.npm_config_cache ?? path.join(homedir(), ".npm");
  await run("bash", ["-e", "-c", commands], {
    cwd: source, maxBuffer: MAX_OUTPUT, env: { PATH, HOME: home, TMPDIR: scratch, npm_config_cache: cache } as unknown as NodeJS.ProcessEnv,
  });
  const rebuilt = createZip(await collectFiles(path.join(home, "gloss-extension-firefox")));
  if (!rebuilt.equals(packaged)) throw new Error("The package built from the archive is different");
}

export async function writeSourceSubmission({ check = false }: { check?: boolean } = {}): Promise<{ archive: string; firefox: string }> {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "gloss-extension-source-")));
  try {
    const out = path.resolve(process.env.GLOSS_EXTENSION_SOURCE_OUT ?? await mkdtemp(path.join(tmpdir(), "gloss-firefox-submission-")));
    if (!path.relative(ROOT, out).startsWith("..")) throw new Error("The output must be outside the repository");
    const { entries, commit } = await sourceEntries();
    const directory = await buildExtensionPackage({ outputDirectory: path.join(scratch, "firefox"), browser: "firefox" });
    const { version } = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")) as { version: string };
    const packaged = createZip(await collectFiles(directory));
    const npm = (await run("npm", ["--version"])).stdout.trim();
    const instructions = buildInstructions({ version, commit, npm, node: process.versions.node, build: process.env.GLOSS_BUILD });
    const firefox = path.join(out, `gloss-extension-firefox-${version}.zip`);
    const archive = path.join(out, `gloss-extension-source-${version}.zip`);
    await mkdir(out, { recursive: true });
    await writeFile(firefox, packaged, { flag: "wx" });
    await writeFile(archive, createZip([...entries, { path: INSTRUCTIONS_FILE, data: Buffer.from(instructions) }]), { flag: "wx" });
    if (check) await verify(archive, packaged, scratch);
    return { archive, firefox };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--verify");
  writeSourceSubmission({ check }).then(
    ({ archive, firefox }) => process.stdout.write(`Firefox package: ${firefox}\nSource archive: ${archive}\n${check ? "Built again from the archive: every byte is the same\n" : ""}`),
    (error: unknown) => {
      process.stderr.write(`Source archive failed: ${error instanceof Error ? error.message : "unavailable"}\n`);
      process.exitCode = 1;
    },
  );
}
