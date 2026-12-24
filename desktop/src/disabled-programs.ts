// Settings "Block list" of the programs where gloss is off. The settings screen
// owns storage and passes the current list in; this component only edits it and
// reports the new value through onChange. Apps can be added by choosing one
// of the running apps in the list, by the quick action for the app currently
// in front, or (when no list is available) by typing the app's name.

export interface DisabledProgramsOptions {
  container: HTMLElement;
  disabledPrograms: readonly string[];
  /** The program in front of the person right now, when the app knows it. */
  currentProgram: string | null;
  /** Regular apps currently running, offered as a choice; may be absent. */
  availablePrograms?: readonly string[];
  onChange: (programs: string[]) => void;
}

function sameProgram(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

export function renderDisabledPrograms(options: DisabledProgramsOptions): void {
  const { container, currentProgram, onChange } = options;
  const available = (options.availablePrograms ?? []).map((n) => n.trim()).filter(Boolean);
  const programs = options.disabledPrograms
    .map((name) => name.trim())
    .filter((name, index, all) => name !== "" && all.findIndex((other) => sameProgram(other, name)) === index);
  const current = currentProgram?.trim() ?? "";

  function render() {
    const children: HTMLElement[] = [];

    if (programs.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "You haven't turned off gloss for any apps.";
      children.push(empty);
    } else {
      const list = document.createElement("ul");
      list.className = "disabled-programs-list";
      for (const program of programs) {
        const row = document.createElement("li");
        row.className = "disabled-programs-row";

        const name = document.createElement("span");
        name.className = "disabled-programs-name";
        name.textContent = program;

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "link-button";
        remove.textContent = "Turn on";
        remove.setAttribute("aria-label", `Turn gloss back on in ${program}`);
        remove.addEventListener("click", () => {
          const index = programs.findIndex((other) => sameProgram(other, program));
          if (index === -1) return;
          programs.splice(index, 1);
          render();
          onChange([...programs]);
        });

        row.append(name, remove);
        list.append(row);
      }
      children.push(list);
    }

    if (current !== "" && !programs.some((program) => sameProgram(program, current))) {
      const turnOff = document.createElement("button");
      turnOff.type = "button";
      turnOff.className = "secondary disabled-programs-current";
      turnOff.textContent = `Turn off in ${current}`;
      turnOff.addEventListener("click", () => {
        addProgram(current);
      });
      children.push(turnOff);
    }

    // Conscious choice: pick a running app from the list (the frontmost app
    // is included even if the platform list missed it). Existing entries and
    // the quick "current app" action above stay untouched.
    const choices = [...available, ...(current !== "" ? [current] : [])]
      .filter((name, index, all) => !programs.some((p) => sameProgram(p, name)) &&
        all.findIndex((other) => sameProgram(other, name)) === index);
    if (choices.length > 0) {
      const pickRow = document.createElement("div");
      pickRow.className = "disabled-programs-add";
      const select = document.createElement("select");
      select.className = "disabled-programs-input";
      select.setAttribute("aria-label", "Running application to turn gloss off in");
      for (const name of choices) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        select.append(option);
      }
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "secondary";
      pick.textContent = "Turn off in selected app";
      pick.addEventListener("click", () => addProgram(select.value));
      pickRow.append(select, pick);
      children.push(pickRow);
    }

    // Fallback for platforms that cannot list running apps: type the app's
    // name exactly as gloss sees it (usually the name in the app menu).
    const addRow = document.createElement("div");
    addRow.className = "disabled-programs-add";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = choices.length > 0 ? "Or type another app name" : "App name, e.g. Slack";
    input.setAttribute("aria-label", "Application to turn gloss off in");
    input.className = "disabled-programs-input";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "secondary";
    add.textContent = "Turn off in this app";
    const submit = () => {
      addProgram(input.value);
      input.value = "";
      input.focus();
    };
    add.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); submit(); }
    });
    addRow.append(input, add);
    children.push(addRow);

    container.replaceChildren(...children);
  }

  function addProgram(value: string) {
    const name = value.trim();
    if (name === "" || programs.some((program) => sameProgram(program, name))) return;
    programs.push(name);
    render();
    onChange([...programs]);
  }

  render();
}
