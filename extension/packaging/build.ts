import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { checkVersion, referencedFiles, storeManifest } from "../../scripts/extension-package";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_EXTENSION = path.join(ROOT, "extension");
const HARPER_DIST = path.join(ROOT, "node_modules/harper.js/dist");
const PUBLIC_FILES = new Set([".js", ".mjs", ".html", ".css", ".json", ".png", ".svg"]);
const REPLACE_OUTPUT_DIRECTORY = path.join(path.parse(ROOT).root, "Volumes", "ExtSSD", "Projects", "Gloss", "tmp", "gloss-extension");
// A public key fixes Chromium's unpacked local ID. It is added only to the
// owner-approved fixed-output build; the store package keeps its source manifest.
const FIXED_OUTPUT_EXTENSION_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA57uKGxGh18/lHbuwERAH4GO/vKnbdkOPTdej663X5AeXYFVNtvRiJe3/rdQx3VztvbVzabj1amhOW10Gjfr7B57gJ8jggjBoulG5ZlWx4eioFCiPq27+O7f+foRzWX7y0BE7mJPMnAMc2Qh0F/tqkrB1QF6MBkcpdeTdlqIGJXPV90ZmtFEG4cJXgP87Vw8rOKee/2LdLosKdKDNZksiHtc5O/t0Fb2CpMzyh2QA7HAp25FUBxkoIhiPtQYFs7x9JjzqSciMe/HxLsk6lWrLB+y128XhL2GRwyuwfcdPebrTgIJVqCWSjD9/AtFnpLopnVTD101nWF+AfZ28xToXRQIDAQAB";

export type BuildPackageOptions = { outputDirectory?: string; replaceFixedOutput?: boolean; testHarness?: boolean; testRuntime?: boolean };

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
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

async function canonicalOutputPath(target: string): Promise<string> {
  const absolute = path.resolve(target);
  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error("Could not resolve extension output path.");
    existing = parent;
  }
  const canonical = path.resolve(await realpath(existing), path.relative(existing, absolute));
  if (isInside(ROOT, canonical)) throw new Error("Extension output must be outside the repository worktree.");
  await assertOutsideWorktrees(canonical);
  await mkdir(path.dirname(canonical), { recursive: true });
  return canonical;
}

async function assertEmptyDirectory(target: string): Promise<void> {
  await mkdir(target, { recursive: true });
  if ((await readdir(target)).length > 0) throw new Error(`Extension output directory must be empty: ${target}`);
}

async function prepareOutputDirectory(target: string | undefined, replaceFixedOutput: boolean): Promise<string> {
  if (!replaceFixedOutput) {
    const outputDirectory = await canonicalOutputPath(target ?? await mkdtemp(path.join(tmpdir(), "gloss-extension-package-")));
    await assertEmptyDirectory(outputDirectory);
    return outputDirectory;
  }

  const replacementTarget = target ?? REPLACE_OUTPUT_DIRECTORY;
  if (path.resolve(replacementTarget) !== REPLACE_OUTPUT_DIRECTORY) {
    throw new Error("Replacement is allowed only for the fixed extension output directory");
  }
  const parent = path.dirname(REPLACE_OUTPUT_DIRECTORY);
  if (await realpath(parent) !== parent) {
    throw new Error(`Fixed extension output parent must not be a symlink: ${parent}`);
  }
  await assertOutsideWorktrees(REPLACE_OUTPUT_DIRECTORY);
  try {
    const existing = await lstat(REPLACE_OUTPUT_DIRECTORY);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Fixed extension output must be a real directory: ${REPLACE_OUTPUT_DIRECTORY}`);
    }
    await rm(REPLACE_OUTPUT_DIRECTORY, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(REPLACE_OUTPUT_DIRECTORY, { recursive: false });
  return REPLACE_OUTPUT_DIRECTORY;
}

async function copyRuntimeFiles(source: string, destination: string): Promise<void> {
  for (const entry of (await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory() && ["store", "packaging", "tests"].includes(entry.name)) continue;
    if (entry.isFile() && /^(README|CHANGELOG)(\.|$)/i.test(entry.name)) continue;
    if (entry.isFile() && entry.name === "writing-local-checker.js") continue;
    if (entry.isFile() && !PUBLIC_FILES.has(path.extname(entry.name).toLowerCase())) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyRuntimeFiles(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

export function packageManifest(source: Record<string, unknown>, testHarness: boolean, fixedOutput = false) {
  const manifest = storeManifest(source) as Record<string, unknown>;
  if (fixedOutput) manifest.key = FIXED_OUTPUT_EXTENSION_KEY;
  const contentScripts = manifest.content_scripts as { js?: string[] }[];
  if (contentScripts?.[0]) {
    const scripts = contentScripts[0].js ?? [];
    contentScripts[0].js = ["writing-shared.js", ...scripts.filter((script) => script !== "writing-shared.js")];
  }
  manifest.content_security_policy = { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';" };
  if (testHarness) {
    manifest.background = { service_worker: "writing-test-worker.js", type: "module" };
  }
  return manifest;
}

export async function buildExtensionPackage(options: BuildPackageOptions = {}): Promise<string> {
  const explicit = options.outputDirectory ?? process.env.GLOSS_EXTENSION_PACKAGE_OUT;
  const outputDirectory = await prepareOutputDirectory(explicit, options.replaceFixedOutput === true);

  await copyRuntimeFiles(SOURCE_EXTENSION, outputDirectory);
  const rawManifest = JSON.parse(await readFile(path.join(SOURCE_EXTENSION, "manifest.json"), "utf8")) as Record<string, unknown>;
  const manifest = packageManifest(
    rawManifest,
    Boolean(options.testHarness),
    options.replaceFixedOutput === true,
  );
  manifest.version = checkVersion(manifest.version);
  await writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const buildOptions = {
    absWorkingDir: ROOT,
    bundle: true,
    legalComments: "none" as const,
    minify: true,
    platform: "browser" as const,
    sourcemap: false,
    target: "chrome128",
    metafile: true,
  };
  const browserFsGuard: Plugin = {
    name: "harper-browser-filesystem-guard",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^fs$/ }, () => ({ path: "fs", namespace: "gloss-browser-fs" }));
      esbuild.onLoad({ filter: /.*/, namespace: "gloss-browser-fs" }, () => ({
        contents: "export function readFile() { throw new Error('Filesystem access is unavailable in this browser runtime'); }",
        loader: "js",
      }));
    },
  };
  const localCheckerAlias: Plugin = {
    name: "gloss-background-harper-checker",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^\.\/writing-local-checker\.js$/ }, (args) => {
        if (path.resolve(args.importer) !== path.join(SOURCE_EXTENSION, "background.js")) return undefined;
        return { path: path.join(SOURCE_EXTENSION, "packaging/harper-checker.ts") };
      });
    },
  };
  const results = await Promise.all([
    build({ ...buildOptions, entryPoints: [path.join(SOURCE_EXTENSION, "packaging/writing-api.ts")], format: "iife", outfile: path.join(outputDirectory, "writing-shared.js") }),
    build({
      ...buildOptions,
      define: { "globalThis.__GLOSS_TEST_RUNTIME__": options.testRuntime ? "true" : "false" },
      plugins: [browserFsGuard, localCheckerAlias],
      entryPoints: [path.join(SOURCE_EXTENSION, "background.js")],
      format: "esm",
      outfile: path.join(outputDirectory, "background.js"),
    }),
    ...(options.testHarness
      ? [build({ ...buildOptions, plugins: [browserFsGuard], entryPoints: [path.join(SOURCE_EXTENSION, "packaging/test-service-worker.ts")], format: "esm", outfile: path.join(outputDirectory, "writing-test-worker.js") })]
      : []),
  ]);

  // harper.js resolves this URL relative to its bundled module. Copy the exact
  // installed WebAssembly asset beside it so no runtime URL leaves the package.
  await copyFile(path.join(HARPER_DIST, "harper_wasm_bg.wasm"), path.join(outputDirectory, "harper_wasm_bg.wasm"));
  const bundledPackages = new Set<string>();
  for (const result of results) {
    for (const output of Object.values(result.metafile?.outputs ?? {})) {
      for (const [input, details] of Object.entries(output.inputs)) {
        if (details.bytesInOutput <= 0 || !input.includes("node_modules/")) continue;
        const dependency = input.split("node_modules/")[1].split("/");
        bundledPackages.add(dependency[0].startsWith("@") ? dependency.slice(0, 2).join("/") : dependency[0]);
      }
    }
  }
  const licensePaths: Record<string, string> = {
    "harper.js": "node_modules/harper.js/LICENSE",
    zod: "node_modules/zod/LICENSE",
  };
  for (const dependency of bundledPackages) {
    if (!licensePaths[dependency]) throw new Error(`No bundled license mapping for runtime dependency: ${dependency}`);
  }
  await copyFile(path.join(ROOT, "LICENSE"), path.join(outputDirectory, "LICENSE"));
  await mkdir(path.join(outputDirectory, "licenses"), { recursive: true });
  const notice: string[] = ["Bundled runtime libraries and licenses:"];
  for (const dependency of [...bundledPackages].sort()) {
    const packageJson = JSON.parse(await readFile(path.join(ROOT, "node_modules", dependency, "package.json"), "utf8")) as { version?: string; license?: string };
    const licensePath = licensePaths[dependency];
    if (!licensePath) throw new Error(`No bundled license mapping for runtime dependency: ${dependency}`);
    const target = path.join(outputDirectory, "licenses", `${dependency.replaceAll("/", "-")}-LICENSE.txt`);
    await copyFile(path.join(ROOT, licensePath), target);
    notice.push(`- ${dependency} ${packageJson.version ?? "unknown version"} (${packageJson.license ?? "license not declared"})`);
  }
  await copyFile(
    path.join(SOURCE_EXTENSION, "licenses/google-books-ngram-notice.txt"),
    path.join(outputDirectory, "licenses/google-books-ngram-notice.txt"),
  );
  notice.push(
    "",
    "Bundled frequency data:",
    "- Google Books Ngram Viewer, English 1-grams v20200217 (CC BY 3.0 Unported): compact core/common spelling list for 3-12 character words plus 16 corpus targets; the full frequency table is not bundled.",
    "  Source: https://storage.googleapis.com/books/ngrams/books/datasetsv3.html",
    "  Changes: see google-books-ngram-notice.txt.",
  );
  await writeFile(path.join(outputDirectory, "licenses/README.txt"), `${notice.join("\n")}\n`);

  for (const file of referencedFiles(manifest)) {
    try {
      await stat(path.join(outputDirectory, file));
    } catch {
      throw new Error(`Extension package is missing a manifest resource: ${file}`);
    }
  }
  return outputDirectory;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  buildExtensionPackage({
    replaceFixedOutput: process.argv.includes("--replace-fixed-output"),
    testHarness: process.argv.includes("--test-harness"),
    testRuntime: process.argv.includes("--test-runtime"),
  }).then(
    (directory) => process.stdout.write(`Extension package: ${directory}\n`),
    (error: unknown) => {
      process.stderr.write(`Extension package failed: ${error instanceof Error ? error.message : "unavailable"}\n`);
      process.exitCode = 1;
    },
  );
}
