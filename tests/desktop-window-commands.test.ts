import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

// Every app command must be declared in the Tauri app manifest and granted
// to exactly the windows whose code calls it. Tauri enforces the lists in
// `capabilities/`; the Rust test `window_permission_tests` proves the
// refusals. This file keeps the lists and the window code in step.

const TAURI = "desktop/src-tauri";
const WINDOWS = ["settings", "panel", "card", "badge", "dictation", "first-run"] as const;
type WindowLabel = (typeof WINDOWS)[number];

const read = (path: string) => readFileSync(path, "utf8");
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** Commands the app manifest declares (shared by build.rs and the Rust test). */
function manifestCommands(): string[] {
  const path = `${TAURI}/app_commands.rs`;
  return existsSync(path) ? [...read(path).matchAll(/^\s*"([a-z0-9_]+)",$/gm)].map((match) => match[1]!) : [];
}

/** Commands `generate_handler!` can run. */
function handledCommands(): string[] {
  const block = /generate_handler!\[([\s\S]*?)\n\s*\]\)/.exec(read(`${TAURI}/src/lib.rs`))?.[1] ?? "";
  return [...block.matchAll(/commands::(\w+)/g)].map((match) => match[1]!);
}

type Capability = { windows?: string[]; webviews?: string[]; remote?: unknown; permissions: string[] };

function capabilities(): Capability[] {
  return readdirSync(`${TAURI}/capabilities`)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(read(join(TAURI, "capabilities", file))) as Capability);
}

function permissionsOf(label: WindowLabel): string[] {
  return capabilities()
    .filter((capability) => capability.windows?.includes(label))
    .flatMap((capability) => capability.permissions);
}

function grantedCommands(label: WindowLabel): string[] {
  return sorted(
    permissionsOf(label)
      .filter((permission) => permission.startsWith("allow-"))
      .map((permission) => permission.slice("allow-".length).replaceAll("-", "_")),
  );
}

/** The scripts a window page loads, with everything they import at run time. */
function windowSources(label: WindowLabel): string[] {
  const found = new Set<string>();
  const visit = (path: string) => {
    if (found.has(path)) return;
    found.add(path);
    const code = read(path);
    const specifiers = [
      ...[...code.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.[^"]+)"/gm)],
      ...[...code.matchAll(/^import\s+"(\.[^"]+)"/gm)],
      ...[...code.matchAll(/\bimport\(\s*"(\.[^"]+)"/g)],
    ].map((match) => match[1]!);
    for (const specifier of specifiers) {
      const base = normalize(join(dirname(path), specifier));
      const file = [base, `${base}.ts`, `${base}/index.ts`].find((candidate) => /\.ts$/.test(candidate) && existsSync(candidate));
      if (file) visit(file);
      else if (!/\.\w+$/.test(base)) throw new Error(`${path} imports ${specifier}, which this test cannot follow`);
    }
  };
  for (const [, script] of read(`desktop/${label}.html`).matchAll(/<script type="module" src="\/([^"]+)"/g)) {
    visit(`desktop/${script}`);
  }
  return [...found];
}

/** Commands named in one source: the first argument of a direct call, plus
 * any literal that is a known command (some helpers take the name later). */
function commandsNamedIn(code: string, known: ReadonlySet<string>): string[] {
  const direct = [...code.matchAll(/\b(?:invoke|call|send)(?:<[^()]*>)?\(\s*"([a-z][a-z0-9_]*)"/g)].map((match) => match[1]!);
  const literals = [...code.matchAll(/"([a-z]+(?:_[a-z]+)+)"/g)].map((match) => match[1]!).filter((name) => known.has(name));
  return [...direct, ...literals];
}

function calledCommands(label: WindowLabel): string[] {
  const known = new Set([...handledCommands(), ...manifestCommands()]);
  return sorted(windowSources(label).flatMap((path) => commandsNamedIn(read(path), known)));
}

describe("each window may call only its own commands", () => {
  it("covers every window of the app and grants nothing by pattern", () => {
    const config = JSON.parse(read(`${TAURI}/tauri.conf.json`)) as {
      app: { windows: Array<{ label: string }>; security: { capabilities?: unknown } };
    };
    expect(sorted(config.app.windows.map((window) => window.label))).toEqual(sorted(WINDOWS));
    expect(config.app.security.capabilities).toBeUndefined();
    for (const capability of capabilities()) {
      expect(capability.windows).toHaveLength(1);
      expect(WINDOWS).toContain(capability.windows![0]);
      expect(capability.webviews).toBeUndefined();
      expect(capability.remote).toBeUndefined();
    }
  });

  it("declares exactly the commands the app can run", () => {
    expect(manifestCommands().length).toBeGreaterThan(40);
    expect(sorted(manifestCommands())).toEqual(sorted(handledCommands()));
    expect(read(`${TAURI}/build.rs`)).toContain("AppManifest::new().commands(APP_COMMANDS)");
  });

  it("puts every declared command on the list of at least one window", () => {
    const granted = new Set(WINDOWS.flatMap(grantedCommands));
    expect(manifestCommands().filter((command) => !granted.has(command))).toEqual([]);
    expect([...granted].filter((command) => !manifestCommands().includes(command))).toEqual([]);
  });

  it.each(WINDOWS)("the %s window is granted exactly what its code calls", (label) => {
    const called = calledCommands(label);
    expect(called.length).toBeGreaterThan(0);
    expect(grantedCommands(label)).toEqual(called);
  });

  it("finds commands however a window names them", () => {
    const known = new Set(["open_practice", "card_undo"]);
    expect(commandsNamedIn('void invoke<Overview | null>("brand_new", {})', known)).toEqual(["brand_new"]);
    expect(commandsNamedIn('run(button, note, "open_practice"); sendDecision("undo", "card_undo")', known)).toEqual([
      "open_practice",
      "card_undo",
    ]);
    expect(commandsNamedIn('kind: "key_rejected"', known)).toEqual([]);
  });

  it("grants plugin access by single permission, and only where it is used", () => {
    const plugins = (label: WindowLabel) => sorted(permissionsOf(label).filter((permission) => permission.includes(":")));
    const listen = ["core:event:allow-listen", "core:event:allow-unlisten"];
    for (const label of ["settings", "card", "badge"] as const) expect(plugins(label)).toEqual(listen);
    expect(plugins("panel")).toEqual([...listen, "core:window:allow-start-dragging"]);
    expect(plugins("dictation")).toEqual(["core:event:allow-emit", ...listen]);
    for (const label of WINDOWS) {
      const code = windowSources(label).map(read).join("\n");
      expect(/\.emit\(/.test(code)).toBe(label === "dictation");
      expect(read(`desktop/${label}.html`).includes("data-tauri-drag-region")).toBe(label === "panel");
    }
    // The compact window draws its own header, so that one carries the mark too.
    expect(read("desktop/src/compact-window.ts")).toContain('setAttribute("data-tauri-drag-region", "deep")');
  });
});
