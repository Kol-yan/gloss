import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { buildVersion, firefoxManifest, referencedFiles, storeManifest } from "../../scripts/extension-package";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_EXTENSION = path.join(ROOT, "extension");
const HARPER_DIST = path.join(ROOT, "node_modules/harper.js/dist");
const PUBLIC_FILES = new Set([".js", ".mjs", ".html", ".css", ".json", ".png", ".svg"]);
// The fixed output folder is a local setting: GLOSS_EXTENSION_OUTPUT_DIR names
// the Chrome folder and the Firefox folder is its sibling with a "-firefox" suffix.
const FIXED_OUTPUT_ENV = "GLOSS_EXTENSION_OUTPUT_DIR";

function fixedOutputDirectory(browser: ExtensionBrowser): string {
  const configured = process.env[FIXED_OUTPUT_ENV]?.trim();
  if (!configured) {
    throw new Error(`Set ${FIXED_OUTPUT_ENV} to the folder that --replace-fixed-output may rebuild`);
  }
  const chrome = path.resolve(configured);
  return browser === "firefox" ? `${chrome}-firefox` : chrome;
}
// A public key gives every Chrome build the same permanent ID, whichever folder
// it is loaded from. The Mac app hands its session to that ID only. A store
// assigns its own ID, so the store package has no key.
const EXTENSION_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA57uKGxGh18/lHbuwERAH4GO/vKnbdkOPTdej663X5AeXYFVNtvRiJe3/rdQx3VztvbVzabj1amhOW10Gjfr7B57gJ8jggjBoulG5ZlWx4eioFCiPq27+O7f+foRzWX7y0BE7mJPMnAMc2Qh0F/tqkrB1QF6MBkcpdeTdlqIGJXPV90ZmtFEG4cJXgP87Vw8rOKee/2LdLosKdKDNZksiHtc5O/t0Fb2CpMzyh2QA7HAp25FUBxkoIhiPtQYFs7x9JjzqSciMe/HxLsk6lWrLB+y128XhL2GRwyuwfcdPebrTgIJVqCWSjD9/AtFnpLopnVTD101nWF+AfZ28xToXRQIDAQAB";

export type ExtensionBrowser = "chrome" | "firefox";
export type BuildPackageOptions = {
  outputDirectory?: string;
  replaceFixedOutput?: boolean;
  testHarness?: boolean;
  testRuntime?: boolean;
  browser?: ExtensionBrowser;
  // The package for the Chrome Web Store, which refuses a manifest with a key.
  storeListing?: boolean;
  // The file that names the source commit; the default is VERSION in the root.
  versionFile?: string;
  // Tests of moving to the store copy: the ID of the store copy they built.
  testStoreId?: string;
};
export type BuildPackagesOptions = Omit<BuildPackageOptions, "browser" | "storeListing" | "versionFile"> & { firefoxOutputDirectory?: string };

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

async function prepareOutputDirectory(
  target: string | undefined,
  replaceFixedOutput: boolean,
  browser: ExtensionBrowser,
): Promise<string> {
  if (!replaceFixedOutput) {
    const outputDirectory = await canonicalOutputPath(target ?? await mkdtemp(path.join(tmpdir(), "gloss-extension-package-")));
    await assertEmptyDirectory(outputDirectory);
    return outputDirectory;
  }

  const fixedDirectory = fixedOutputDirectory(browser);
  const replacementTarget = target ?? fixedDirectory;
  if (path.resolve(replacementTarget) !== fixedDirectory) {
    throw new Error("Replacement is allowed only for the fixed extension output directory");
  }
  if (isInside(ROOT, fixedDirectory)) throw new Error("Extension output must be outside the repository worktree.");
  const parent = path.dirname(fixedDirectory);
  if (!existsSync(parent)) throw new Error(`Fixed extension output parent does not exist: ${parent}`);
  if (await realpath(parent) !== parent) {
    throw new Error(`Fixed extension output parent must not be a symlink: ${parent}`);
  }
  await assertOutsideWorktrees(fixedDirectory);
  try {
    const existing = await lstat(fixedDirectory);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Fixed extension output must be a real directory: ${fixedDirectory}`);
    }
    // Never wipe a folder that is not an earlier package build.
    if ((await readdir(fixedDirectory)).length > 0 && !existsSync(path.join(fixedDirectory, "manifest.json"))) {
      throw new Error(`Fixed extension output is not an earlier package build: ${fixedDirectory}`);
    }
    await rm(fixedDirectory, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(fixedDirectory, { recursive: false });
  return fixedDirectory;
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

export function packageManifest(
  source: Record<string, unknown>,
  testHarness: boolean,
  permanentId = false,
  browser: ExtensionBrowser = "chrome",
) {
  const manifest = (browser === "firefox" ? firefoxManifest(source) : storeManifest(source)) as Record<string, unknown>;
  if (permanentId && browser === "chrome") manifest.key = EXTENSION_KEY;
  const contentScripts = manifest.content_scripts as { js?: string[] }[];
  if (contentScripts?.[0]) {
    const scripts = contentScripts[0].js ?? [];
    contentScripts[0].js = ["writing-shared.js", ...scripts.filter((script) => script !== "writing-shared.js")];
  }
  manifest.content_security_policy = { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';" };
  if (testHarness) {
    manifest.background = browser === "firefox"
      ? { scripts: ["writing-test-worker.js"], type: "module" }
      : { service_worker: "writing-test-worker.js", type: "module" };
  }
  return manifest;
}

export async function buildExtensionPackage(options: BuildPackageOptions = {}): Promise<string> {
  const browser = options.browser ?? "chrome";
  const explicit = options.outputDirectory
    ?? (options.replaceFixedOutput ? undefined : process.env.GLOSS_EXTENSION_PACKAGE_OUT);
  const outputDirectory = await prepareOutputDirectory(explicit, options.replaceFixedOutput === true, browser);

  await copyRuntimeFiles(SOURCE_EXTENSION, outputDirectory);
  const rawManifest = JSON.parse(await readFile(path.join(SOURCE_EXTENSION, "manifest.json"), "utf8")) as Record<string, unknown>;
  const manifest = packageManifest(
    rawManifest,
    Boolean(options.testHarness),
    options.storeListing !== true,
    browser,
  );
  manifest.version = buildVersion(rawManifest);
  await writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const buildOptions = {
    absWorkingDir: ROOT,
    bundle: true,
    legalComments: "none" as const,
    // Store reviewers read this code.
    minify: false,
    platform: "browser" as const,
    sourcemap: false,
    target: browser === "firefox" ? "firefox140" : "chrome128",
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
    // The settings page shows problems with the same line as every other surface.
    build({ ...buildOptions, entryPoints: [path.join(ROOT, "src/shared/suggestions/ui/status-line.ts")], format: "esm", outfile: path.join(outputDirectory, "lib/status-line.mjs") }),
    build({
      ...buildOptions,
      define: {
        "globalThis.__GLOSS_TEST_RUNTIME__": options.testRuntime ? "true" : "false",
        "globalThis.__GLOSS_TEST_STORE_ID__": JSON.stringify(options.testStoreId ?? ""),
        "globalThis.__GLOSS_EXTENSION_VERSION__": JSON.stringify(rawManifest.version_name),
      },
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
  await copyFile(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), path.join(outputDirectory, "THIRD_PARTY_NOTICES.md"));
  // A build from a source archive has no Git data. When its VERSION file names
  // the commit, the package keeps it, as the Mac app does.
  const versionFile = options.versionFile ?? path.join(ROOT, "VERSION");
  if (existsSync(versionFile)) await copyFile(versionFile, path.join(outputDirectory, "VERSION"));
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

export async function buildExtensionPackages(options: BuildPackagesOptions = {}): Promise<{
  chromeDirectory: string;
  firefoxDirectory: string;
}> {
  const replaceFixedOutput = options.replaceFixedOutput === true;
  if (replaceFixedOutput && (options.outputDirectory || options.firefoxOutputDirectory)) {
    throw new Error("Fixed extension outputs cannot be combined with custom output directories");
  }

  const requestedChromeDirectory = replaceFixedOutput
    ? undefined
    : options.outputDirectory ?? process.env.GLOSS_EXTENSION_PACKAGE_OUT;
  const defaultParent = replaceFixedOutput || requestedChromeDirectory
    ? null
    : await mkdtemp(path.join(tmpdir(), "gloss-extension-package-"));
  const chromeOutputDirectory = requestedChromeDirectory
    ?? (defaultParent ? path.join(defaultParent, "gloss-extension") : undefined);
  const firefoxOutputDirectory = replaceFixedOutput
    ? undefined
    : options.firefoxOutputDirectory
      ?? (chromeOutputDirectory
        ? path.join(path.dirname(chromeOutputDirectory), `${path.basename(chromeOutputDirectory)}-firefox`)
        : defaultParent ? path.join(defaultParent, "gloss-extension-firefox") : undefined);

  const common = {
    replaceFixedOutput,
    testHarness: options.testHarness,
    testRuntime: options.testRuntime,
  };
  const chromeDirectory = await buildExtensionPackage({
    ...common,
    ...(chromeOutputDirectory ? { outputDirectory: chromeOutputDirectory } : {}),
    browser: "chrome",
  });
  const firefoxDirectory = await buildExtensionPackage({
    ...common,
    ...(firefoxOutputDirectory ? { outputDirectory: firefoxOutputDirectory } : {}),
    browser: "firefox",
  });
  return { chromeDirectory, firefoxDirectory };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  buildExtensionPackages({
    replaceFixedOutput: process.argv.includes("--replace-fixed-output"),
    testHarness: process.argv.includes("--test-harness"),
    testRuntime: process.argv.includes("--test-runtime"),
  }).then(
    ({ chromeDirectory, firefoxDirectory }) => process.stdout.write(
      `Chrome extension package: ${chromeDirectory}\nFirefox extension package: ${firefoxDirectory}\n`,
    ),
    (error: unknown) => {
      process.stderr.write(`Extension package failed: ${error instanceof Error ? error.message : "unavailable"}\n`);
      process.exitCode = 1;
    },
  );
}
