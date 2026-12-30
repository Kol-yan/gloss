import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findDownload, resetReleaseCache } from "@/server/releases/latest";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("release workflows", () => {
  const release = read(".github/workflows/release.yml");
  const desktop = read(".github/workflows/desktop-macos.yml");
  const ci = read(".github/workflows/ci.yml");
  const config = JSON.parse(read("release-please-config.json")) as Record<string, unknown>;

  it("runs the automatic release step only when RELEASES_ENABLED is true", () => {
    expect(release).toMatch(/if: github\.event_name == 'workflow_dispatch' \|\| vars\.RELEASES_ENABLED == 'true'/);
    expect(release).toContain("workflow_dispatch:");
  });

  it("creates drafts and publishes only after the files are attached", () => {
    expect(config.draft).toBe(true);
    expect(config["force-tag-creation"]).toBe(true);
    expect(release).toMatch(/gh release create "\$TAG" --draft/);
    expect(release).toMatch(/publish:\s+needs: \[plan, desktop, extension-macos, extension\]/);
    expect(release).toContain("--draft=false");
    expect(desktop).not.toContain("release edit");
  });

  it("builds the extension release file with the real packager, not by zipping the source folder", () => {
    expect(release).toContain("npm run extension:zip");
    expect(release).toContain("harper_wasm_bg.wasm");
    expect(release).toContain("writing-local-checker");
    expect(release).not.toMatch(/zip -r/);
  });

  it("does not move GitHub's latest release to a product", () => {
    expect(release).not.toContain("keep-desktop-latest");
    expect(release).not.toMatch(/--latest(?!=false)/);
    expect(desktop).not.toMatch(/--latest/);
  });

  it("creates the engine folder before the Rust checks on a clean checkout", () => {
    const create = desktop.indexOf("mkdir -p src-tauri/engine");
    expect(create).toBeGreaterThan(-1);
    expect(create).toBeLessThan(desktop.indexOf("cargo test"));
  });

  it("stops the Mac build on a lint, with a fixed Rust version", () => {
    expect(desktop).toContain("cargo clippy --all-targets -- -D warnings");
    expect(desktop).toMatch(/toolchain: "\d+\.\d+\.\d+"/);
    expect(desktop).not.toContain("rust-toolchain@stable");
  });

  it("lints the commits of a push without the published history", () => {
    expect(ci).toContain("scripts/commitlint-push.sh");
    expect(ci).toContain("npm run check:docs");
  });
});

// Runs the shell steps of the workflows as they are written, with `gh`, `git` and
// `npm` replaced by programs that only write their arguments to a log. Nothing
// leaves the machine: the log is the list of commands a release would run.
describe("release dry run", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gloss-release-"));
    mkdirSync(path.join(dir, "bin"));
    const fake = (name: string, body: string) => {
      writeFileSync(path.join(dir, "bin", name), `#!/bin/bash\necho "${name} $*" >> "$DRY_LOG"\n${body}\n`);
      chmodSync(path.join(dir, "bin", name), 0o755);
    };
    fake("gh", 'if [ "$1 $2" = "release view" ]; then exit "${RELEASE_EXISTS:-1}"; fi');
    fake("git", 'if [ "$1" = ls-remote ]; then exit 2; fi');
    fake("sha256sum", "true");
    for (const file of ["package.json", "CHANGELOG.md", "extension/manifest.json", "extension/CHANGELOG.md", "desktop/package.json", "desktop/src-tauri/tauri.conf.json", "desktop/CHANGELOG.md"]) {
      cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The `run: |` block that follows a marker, without its indentation.
  function script(workflow: string, marker: string): string {
    const source = read(`.github/workflows/${workflow}`);
    const at = source.indexOf(marker);
    expect(at, marker).toBeGreaterThan(-1);
    const [, indent, body] = /^( *)run: \|\n([\s\S]*)/m.exec(source.slice(at)) ?? [];
    const lines: string[] = [];
    for (const line of body.split("\n")) {
      if (line.trim() && !line.startsWith(`${indent}  `)) break;
      lines.push(line.slice(indent.length + 2));
    }
    return lines.join("\n");
  }

  function run(body: string, env: Record<string, string>) {
    const log = path.join(dir, "log");
    const output = path.join(dir, "output");
    for (const file of [log, output]) writeFileSync(file, "");
    // GitHub runs a step with `bash -e`.
    const result = spawnSync("bash", ["-e", "-c", body], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, DRY_LOG: log, GITHUB_OUTPUT: output, GITHUB_SHA: "abc123", GITHUB_REF_NAME: "main", ...env },
    });
    return { status: result.status, text: result.stdout + result.stderr, commands: readFileSync(log, "utf8").trim().split("\n"), output: readFileSync(output, "utf8") };
  }

  const manual = (tag: string, env = {}) => run(script("release.yml", "- id: manual"), { TAG: tag, ...env });
  const versions = JSON.parse(read(".release-please-manifest.json")) as Record<string, string>;

  it("starts a draft for each product with the notes of its own version", () => {
    for (const [component, key] of [["web", "."], ["extension", "extension"], ["desktop", "desktop"]]) {
      const tag = `${component}-v${versions[key]}`;
      const result = manual(tag);
      expect(result.status, result.text).toBe(0);
      expect(result.commands).toEqual([
        `gh release view ${tag}`,
        `git ls-remote --exit-code --tags origin refs/tags/${tag}`,
        `git tag ${tag} abc123`,
        `git push origin refs/tags/${tag}`,
        `gh release create ${tag} --draft --verify-tag --title ${tag} --notes-file notes.md`,
      ]);
      expect(result.output).toBe(`released=true\n${component}_tag=${tag}\n`);
      const notes = readFileSync(path.join(dir, "notes.md"), "utf8");
      expect(notes).toContain("### ");
      expect(notes).not.toMatch(/^## /m);
    }
  });

  it("takes only the section of the exact version", () => {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "0.1.0" }));
    writeFileSync(path.join(dir, "CHANGELOG.md"), "# Changelog\n\n## [0.1.0-alpha.1](x) (2026-12-22)\n\nalpha\n\n## [0.1.0](x) (2026-12-23)\n\nstable\n\n## 0.1.01\n\nother\n");
    expect(manual("web-v0.1.0").status).toBe(0);
    expect(readFileSync(path.join(dir, "notes.md"), "utf8").trim()).toBe("stable");
    writeFileSync(path.join(dir, "CHANGELOG.md"), "# Changelog\n\n## 0.1.0\n\n## 0.0.9\n\nold\n");
    const empty = manual("web-v0.1.0");
    expect(empty.status).toBe(1);
    expect(empty.text).toContain("has no entry for 0.1.0");
    expect(empty.commands).toEqual(["gh release view web-v0.1.0"]);
  });

  it("refuses other tags and versions without touching GitHub", () => {
    for (const tag of ["v0.1.0", "mobile-v0.1.0", "web-v0.1", "web-v0.1.0-alpha", "web-v0.1.0-gamma.1", "web-v0.1.0-alpha.1.2", "web-v0.1.0-alpha.1; echo x", "submission-2026-11-04"]) {
      const result = manual(tag);
      expect(result.status, tag).toBe(1);
      expect(result.commands, tag).toEqual([""]);
    }
    expect(manual("extension-v9.9.9-rc.1").text).toContain("extension/manifest.json on main does not say 9.9.9-rc.1");
  });

  it("only attaches files again when the release exists", () => {
    const result = manual("desktop-v0.0.1-beta.2", { RELEASE_EXISTS: "0" });
    expect(result.status).toBe(0);
    expect(result.commands).toEqual(["gh release view desktop-v0.0.1-beta.2"]);
  });

  it("publishes a version with a suffix as a pre-release, after approval", () => {
    const result = run(script("release.yml", "- name: Publish the releases"), { TAGS: "web-v0.1.0-alpha.1  desktop-v0.2.0" });
    expect(result.status, result.text).toBe(0);
    expect(result.commands).toEqual([
      "gh release edit web-v0.1.0-alpha.1 --draft=false --latest=false --prerelease=true",
      "gh release edit desktop-v0.2.0 --draft=false --latest=false --prerelease=false",
    ]);
    expect(read(".github/workflows/release.yml")).toMatch(/\n {2}publish:\n(?: {4}.*\n)*? {4}environment: release\n/);
  });

  it("asks for approval only when something was released and every build succeeded", () => {
    const condition = /\n {2}publish:\n[\s\S]*?\n {4}if: (.*)/.exec(read(".github/workflows/release.yml"))?.[1] ?? "";
    expect(condition).toContain("needs.plan.outputs.released == 'true'");
    expect(condition).toContain("needs.desktop.result == 'success'");
    expect(condition).toContain("needs.extension-macos.result == 'success'");
    expect(condition).toContain("needs.extension.result == 'skipped'");
  });

  // The whole alpha up to the approval: drafts, the real extension package and
  // the file names, then what the download links make of the published files.
  it("rehearses the current versions up to the publish step", { timeout: 120_000 }, async () => {
    const tags = { web: `web-v${versions["."]}`, extension: `extension-v${versions.extension}`, desktop: `desktop-v${versions.desktop}` };
    for (const tag of Object.values(tags)) expect(manual(tag).status, tag).toBe(0);

    const checked = run(script("desktop-macos.yml", "- name: Check the version matches the release tag").replaceAll("src-tauri/", "desktop/src-tauri/").replace("package.json", "desktop/package.json"), { TAG: tags.desktop });
    expect(checked.status, checked.text).toBe(0);

    // The real packager, from this repository.
    writeFileSync(path.join(dir, "bin/npm"), `#!/bin/bash\necho "npm $*" >> "$DRY_LOG"\ncd "${root}" && exec npx tsx extension/packaging/zip.ts\n`);
    chmodSync(path.join(dir, "bin/npm"), 0o755);
    const packaged = run(script("release.yml", "- name: Package the extension"), { TAG: tags.extension, GLOSS_BUILD: "12", RUNNER_TEMP: dir });
    expect(packaged.status, packaged.text).toBe(0);
    const zip = `gloss-extension-${versions.extension}.zip`;
    expect(packaged.commands).toEqual(["npm run extension:zip", `gh release upload ${tags.extension} release/${zip} --clobber`]);
    rmSync(path.join(dir, "release"), { recursive: true });

    mkdirSync(path.join(dir, "bundle/dmg"), { recursive: true });
    writeFileSync(path.join(dir, `bundle/dmg/gloss_${versions.desktop.split("-")[0]}_aarch64.dmg`), "");
    writeFileSync(path.join(dir, "bundle/gloss-macos-arm64.app.zip"), "");
    const named = run(script("desktop-macos.yml", "- name: Name the files after the release").replaceAll("${{ needs.bundle.outputs.mac_arch }}", "arm64"), { TAG: tags.desktop });
    expect(named.status, named.text).toBe(0);
    const macFiles = readdirSync(path.join(dir, "release"));
    const dmg = `gloss-${versions.desktop}-macos-arm64.dmg`;
    expect(macFiles.sort()).toEqual([dmg, `gloss-${versions.desktop}-macos-arm64.app.zip`, "SHA256SUMS.txt"].sort());

    const release = (tag: string, names: string[], draft: boolean) => ({
      tag_name: tag, draft, assets: names.map((name) => ({ name, browser_download_url: `https://github.com/Kol-yan/gloss/releases/download/${tag}/${name}` })),
    });
    const offered = async (draft: boolean) => {
      resetReleaseCache();
      vi.stubGlobal("fetch", async () => Response.json([release(tags.web, [], draft), release(tags.extension, [zip], draft), release(tags.desktop, macFiles, draft)]));
      return [await findDownload("mac"), await findDownload("extension")];
    };
    try {
      expect(await offered(true)).toEqual([{ status: "none" }, { status: "none" }]);
      expect(await offered(false)).toMatchObject([
        { version: versions.desktop, url: expect.stringMatching(new RegExp(`/${dmg}$`)) },
        { version: versions.extension, url: expect.stringMatching(new RegExp(`/${zip}$`)) },
      ]);
    } finally {
      vi.unstubAllGlobals();
      resetReleaseCache();
    }

    const published = run(script("release.yml", "- name: Publish the releases"), { TAGS: Object.values(tags).join(" ") });
    expect(published.commands).toEqual(Object.values(tags).map((tag) =>
      `gh release edit ${tag} --draft=false --latest=false --prerelease=${tag.includes("-", tag.indexOf("-v") + 2)}`));
  });

  it("names the Mac files after the full version", () => {
    mkdirSync(path.join(dir, "bundle/dmg"), { recursive: true });
    writeFileSync(path.join(dir, "bundle/dmg/gloss_0.1.0_aarch64.dmg"), "");
    writeFileSync(path.join(dir, "bundle/gloss-macos-arm64.app.zip"), "");
    const body = script("desktop-macos.yml", "- name: Name the files after the release").replaceAll("${{ needs.bundle.outputs.mac_arch }}", "arm64");
    const result = run(body, { TAG: "desktop-v0.1.0-alpha.1" });
    expect(result.status, result.text).toBe(0);
    for (const file of ["gloss-0.1.0-alpha.1-macos-arm64.dmg", "gloss-0.1.0-alpha.1-macos-arm64.app.zip"]) {
      expect(existsSync(path.join(dir, "release", file)), file).toBe(true);
    }
  });
});

describe("Mac jobs", () => {
  const files = readdirSync(path.join(root, ".github/workflows"));
  const macJobs = (file: string) => read(`.github/workflows/${file}`).match(/runs-on: macos/g)?.length ?? 0;

  it("asks for one Mac per push: the app build", () => {
    const onPush = files.filter((file) => /^ {2}(push|pull_request):/m.test(read(`.github/workflows/${file}`)));
    expect(onPush.sort()).toEqual(["ci.yml", "desktop-macos.yml", "release.yml"]);
    expect(onPush.map(macJobs)).toEqual([0, 1, 0]);
    expect(read(".github/workflows/ci.yml")).toContain("name: Extension E2E (Linux)");
  });

  it("runs the extension suite on a Mac every night and before a release", () => {
    const nightly = read(".github/workflows/extension-macos.yml");
    expect(macJobs("extension-macos.yml")).toBe(1);
    expect(nightly).toMatch(/^ {2}schedule:/m);
    expect(nightly).toMatch(/^ {2}workflow_call:/m);
    // Without the app's frontend the tests of the link to the Mac app skip themselves.
    expect(nightly).toMatch(/working-directory: desktop\n {8}run: \|\n {10}npm ci\n {10}npm run build\n/);
    const rust = /toolchain: "(.*)"/;
    expect(rust.exec(nightly)?.[1]).toBe(rust.exec(read(".github/workflows/desktop-macos.yml"))?.[1]);
    const release = read(".github/workflows/release.yml");
    for (const job of ["desktop", "extension-macos"]) {
      expect(release).toMatch(new RegExp(`\\n {2}${job}:\\n {4}needs: plan\\n {4}if: needs\\.plan\\.outputs\\.released == 'true'\\n`));
    }
  });

  describe("lost to a lack of machines", () => {
    const workflow = read(".github/workflows/restart-lost-mac-jobs.yml");
    const LOST = "The job was not acquired by Runner of type hosted even after multiple attempts";
    type Job = { id: number; conclusion: string; steps: number; why?: string };

    // `gh` answers from files and applies the real --jq filters; a restart is only logged.
    function restart(jobs: Job[], { newest = 7, name = "Desktop app (macOS)" } = {}) {
      const dir = mkdtempSync(path.join(tmpdir(), "gloss-restart-"));
      try {
        const save = (file: string, value: unknown) => writeFileSync(path.join(dir, file), JSON.stringify(value));
        save("runs", { workflow_runs: [{ id: newest }] });
        save("jobs", { jobs: jobs.map((job) => ({ ...job, steps: Array(job.steps).fill({}) })) });
        for (const job of jobs) save(`notes-${job.id}`, job.why ? [{ message: job.why }] : []);
        writeFileSync(path.join(dir, "gh"), `#!/bin/bash
url=""; filter=.
while [ $# -gt 0 ]; do
  case "$1" in repos/*) url=$1 ;; --jq) filter=$2; shift ;; esac
  shift
done
case "$url" in
  */rerun) echo "$url" >> "$DIR/log" ;;
  */annotations) id=\${url%/annotations}; jq -r "$filter" "$DIR/notes-\${id##*/}" ;;
  *"/jobs?"*) jq -r "$filter" "$DIR/jobs" ;;
  */runs) jq -r "$filter" "$DIR/runs" ;;
  *) exit 1 ;;
esac
`);
        chmodSync(path.join(dir, "gh"), 0o755);
        writeFileSync(path.join(dir, "log"), "");
        const body = workflow.slice(workflow.indexOf("run: |\n") + 7).replace(/^ {10}/gm, "");
        const result = spawnSync("bash", ["-e", "-c", body], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DIR: dir, GH_REPO: "o/r", RUN_ID: "7", WORKFLOW_ID: "1", WORKFLOW_NAME: name, EVENT: "push", BRANCH: "main" },
        });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(path.join(dir, "log"), "utf8").trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("starts a job again only when no runner took it", () => {
      const rerun = "repos/o/r/actions/jobs/2/rerun";
      expect(restart([{ id: 1, conclusion: "failure", steps: 22 }, { id: 2, conclusion: "cancelled", steps: 0, why: LOST }])).toBe(rerun);
      expect(restart([{ id: 1, conclusion: "failure", steps: 22 }])).toBe("");
      expect(restart([{ id: 1, conclusion: "cancelled", steps: 0, why: "Canceling since a higher priority waiting request exists" }])).toBe("");
      expect(restart([{ id: 1, conclusion: "cancelled", steps: 0 }])).toBe("");
      expect(restart([{ id: 1, conclusion: "cancelled", steps: 22, why: "The operation was canceled." }])).toBe("");
    });

    it("leaves a run alone that a newer push replaced, except a release", () => {
      const lost = [{ id: 2, conclusion: "cancelled", steps: 0, why: LOST }];
      expect(restart(lost, { newest: 8 })).toBe("");
      expect(restart(lost, { newest: 8, name: "Release" })).toBe("repos/o/r/actions/jobs/2/rerun");
    });

    it("stops after three restarts, never runs code of the run and may do little else", () => {
      expect(workflow).toContain("github.event.workflow_run.run_attempt <= 3");
      expect(workflow).not.toMatch(/uses:|contents:/);
      expect(workflow).toContain("permissions: {}");
      for (const name of [...workflow.matchAll(/workflows: \[(.*)\]/g)][0][1].split(", ")) {
        expect(files.some((file) => read(`.github/workflows/${file}`).includes(`\nname: ${JSON.parse(name)}\n`)), name).toBe(true);
      }
    });
  });
});

describe("version settings", () => {
  const release = read(".github/workflows/release.yml");
  const desktop = read(".github/workflows/desktop-macos.yml");
  const config = JSON.parse(read("release-please-config.json"));

  it("counts alphas up and keeps breaking changes below 1.0", () => {
    // "alpha.1", not "alpha": it is the suffix that follows a stable version,
    // and the workflow accepts only numbered ones.
    expect(config).toMatchObject({ versioning: "prerelease", prerelease: true, "prerelease-type": "alpha.1", "bump-minor-pre-major": true, "bump-patch-for-minor-pre-major": true });
    expect(config.packages.extension["extra-files"]).toEqual([{ type: "json", path: "manifest.json", jsonpath: "$.version_name" }]);
    expect(release).toContain("node scripts/sync-extension-version.mjs");
  });

  it("uses one build number for every download", () => {
    expect(release).toContain("build: ${{ github.run_number }}");
    expect(release).toContain("GLOSS_BUILD: ${{ github.run_number }}");
    expect(desktop).toContain("GLOSS_BUILD: ${{ inputs.build }}");
    expect(desktop.match(/tauri -- build .*--config "\$RUNNER_TEMP\/bundle-version\.json"/g)).toHaveLength(2);
  });
});
