// The apps on Settings → Block list. The settings screen owns storage and
// passes the current list in; this component only edits it and reports the new
// value through onChange. An app is added from one menu: the app used last,
// the other open apps, and "Choose another app…" for one that is closed. Where
// the system cannot list open apps, its name is typed instead.

export interface DisabledProgramsOptions {
  container: HTMLElement;
  disabledPrograms: readonly string[];
  /** The program the person used last, when the app knows it. */
  currentProgram: string | null;
  /** Regular apps currently running; empty or absent where unsupported. */
  availablePrograms?: readonly string[];
  /** Asks for an app in a file dialog and answers with the name it runs under,
   * or null when the person cancels. Absent where unsupported. */
  chooseProgram?: () => Promise<string | null>;
  /** A choice that failed, or null once the person tries again. */
  onProblem?: (failure: unknown) => void;
  onChange: (programs: string[]) => void;
}

function sameProgram(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

function distinct(names: readonly string[]): string[] {
  const trimmed = names.map((name) => name.trim()).filter(Boolean);
  return trimmed.filter((name, index) => trimmed.findIndex((other) => sameProgram(other, name)) === index);
}

/** What the menu offers: the last used app first, then the other open ones. */
export function appChoices(
  options: Pick<DisabledProgramsOptions, "disabledPrograms" | "currentProgram" | "availablePrograms">,
): Array<{ name: string; lastUsed: boolean }> {
  const last = options.currentProgram?.trim() ?? "";
  return distinct([last, ...(options.availablePrograms ?? [])])
    .filter((name) => !options.disabledPrograms.some((program) => sameProgram(program, name)))
    .map((name) => ({ name, lastUsed: name === last }));
}

// The app reports news about itself often. The page is drawn again only when
// the news is about this list, and never while the menu is open or a name is
// being typed, so nothing moves under the pointer and the focus stays.
const newest = new WeakMap<HTMLElement, DisabledProgramsOptions>();
const drawn = new WeakMap<HTMLElement, string>();
const busy = new WeakSet<HTMLElement>();

export function renderDisabledPrograms(options: DisabledProgramsOptions): void {
  newest.set(options.container, options);
  if (!busy.has(options.container)) refresh(options.container);
}

function content(options: DisabledProgramsOptions): string {
  return JSON.stringify([options.disabledPrograms, options.currentProgram, options.availablePrograms, Boolean(options.chooseProgram)]);
}

function refresh(container: HTMLElement): void {
  const options = newest.get(container);
  if (options && drawn.get(container) !== content(options)) draw(options);
}

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string, text = ""): HTMLElementTagNameMap[Tag] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(className: string, text: string): HTMLButtonElement {
  const node = element("button", className, text);
  node.type = "button";
  return node;
}

function draw(options: DisabledProgramsOptions): void {
  const { container, onChange } = options;
  const programs = distinct(options.disabledPrograms);
  drawn.set(container, content(options));

  // The list may have changed since this was drawn, for example from the menu
  // bar while the file dialog was open.
  const saved = () => distinct(newest.get(container)?.disabledPrograms ?? options.disabledPrograms);
  const save = (next: string[]) => {
    busy.delete(container);
    options.onProblem?.(null);
    renderDisabledPrograms({ ...(newest.get(container) ?? options), disabledPrograms: next });
    onChange(next);
  };
  const add = (value: string) => {
    const name = value.trim();
    if (name !== "" && !saved().some((program) => sameProgram(program, name))) save([...saved(), name]);
  };

  const rows: HTMLElement[] = programs.map((program) => {
    const row = element("div", "setting-row");
    const title = element("div", "setting-title");
    title.append(element("span", "setting-name", program));
    const side = element("div", "setting-side");
    const remove = button("link-button", "Remove");
    remove.setAttribute("aria-label", `Remove ${program}`);
    remove.addEventListener("click", () => {
      const latest = saved();
      const index = latest.findIndex((other) => sameProgram(other, program));
      const remaining = latest.filter((other) => !sameProgram(other, program));
      save(remaining);
      const nextName = remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
      const nextRow = nextName
        ? [...container.querySelectorAll<HTMLElement>(".setting-row")]
          .find((candidate) => candidate.querySelector(".setting-name")?.textContent === nextName)
        : undefined;
      const nextControl = nextRow?.querySelector<HTMLElement>("button") ??
        container.querySelector<HTMLElement>(".app-add, .app-foot input");
      nextControl?.focus();
    });
    side.append(remove);
    row.append(title, side);
    return row;
  });
  if (rows.length === 0) {
    const row = element("div", "setting-row");
    row.append(element("span", "permission-note", "No apps yet"));
    rows.push(row);
  }

  const foot = element("div", "setting-row app-foot");
  if ((options.availablePrograms ?? []).length > 0) menuFoot(foot, options, add);
  else typedFoot(foot, options, add);
  container.replaceChildren(...rows, foot);
}

function release(container: HTMLElement): void {
  busy.delete(container);
  refresh(container);
}

function menuFoot(foot: HTMLElement, options: DisabledProgramsOptions, add: (name: string) => void): void {
  const { container, chooseProgram } = options;
  const open = button("link-button app-add", "+ Add app");
  open.setAttribute("aria-haspopup", "menu");
  open.setAttribute("aria-expanded", "false");
  foot.append(open);
  let menu: HTMLElement | null = null;

  const outside = (event: Event) => {
    if (!foot.contains(event.target as Node)) close(false);
  };
  const close = (refocus: boolean) => {
    if (!menu) return;
    menu.remove();
    menu = null;
    open.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    release(container);
    // The newest state may have redrawn the button.
    if (refocus) container.querySelector<HTMLElement>(".app-add")?.focus();
  };
  const item = (name: string, run: () => void, note = "") => {
    const row = button("app-menu-item", "");
    row.setAttribute("role", "menuitem");
    row.tabIndex = -1;
    row.append(element("span", "", name));
    if (note) row.append(element("small", "", note));
    row.addEventListener("click", run);
    return row;
  };

  open.addEventListener("click", () => {
    if (menu) {
      close(true);
      return;
    }
    options.onProblem?.(null);
    busy.add(container);
    menu = element("div", "app-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Add app");
    const list = element("div", "app-menu-list");
    for (const choice of appChoices(options)) {
      list.append(item(choice.name, () => {
        close(false);
        add(choice.name);
        container.querySelector<HTMLElement>(".app-add")?.focus();
      }, choice.lastUsed ? "Last used" : ""));
    }
    if (list.childElementCount > 0) menu.append(list);
    if (chooseProgram) {
      if (list.childElementCount > 0) menu.append(element("hr", ""));
      menu.append(item("Choose another app\u2026", () => {
        close(true);
        chooseProgram().then((name) => { if (name) add(name); }, (failure) => options.onProblem?.(failure));
      }));
    }
    foot.append(menu);
    open.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outside, true);
    menu.scrollIntoView({ block: "nearest" });
    menu.querySelector<HTMLElement>(".app-menu-item")?.focus({ preventScroll: true });
  });

  foot.addEventListener("keydown", (event) => {
    if (!menu) return;
    const items = [...menu.querySelectorAll<HTMLElement>(".app-menu-item")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to = event.key === "ArrowDown" ? (at + 1) % items.length
      : event.key === "ArrowUp" ? (at <= 0 ? items.length : at) - 1
      : event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1 : null;
    if (to !== null) {
      event.preventDefault();
      items[to]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close(true);
    }
  });
}

// For systems that cannot list open apps: the name exactly as gloss sees it,
// usually the one in the app's menu.
function typedFoot(foot: HTMLElement, options: DisabledProgramsOptions, add: (name: string) => void): void {
  const { container } = options;
  const input = element("input", "");
  input.type = "text";
  input.placeholder = "App name, e.g. Slack";
  input.setAttribute("aria-label", "App name");
  input.autocomplete = "off";
  input.spellcheck = false;
  const submit = button("link-button", "Add");
  const send = () => {
    add(input.value);
    container.querySelector<HTMLElement>(".app-foot input")?.focus();
  };
  input.addEventListener("input", () => {
    if (input.value === "") busy.delete(container);
    else busy.add(container);
  });
  submit.addEventListener("click", send);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      send();
    }
  });
  foot.append(input, submit);
}
