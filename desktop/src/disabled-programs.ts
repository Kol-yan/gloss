// Settings "Block list" of the programs where gloss is off. The settings screen
// owns storage and passes the current list in; this component only edits it and
// reports the new value through onChange. Apps can be added three ways, all
// reporting through onChange: from the app menu, by the quick action for the
// app currently in front, or by consciously typing the app's name here.

export interface DisabledProgramsOptions {
  container: HTMLElement;
  disabledPrograms: readonly string[];
  /** The program in front of the person right now, when the app knows it. */
  currentProgram: string | null;
  onChange: (programs: string[]) => void;
}

function sameProgram(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

export function renderDisabledPrograms(options: DisabledProgramsOptions): void {
  const { container, currentProgram, onChange } = options;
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

    // Conscious manual choice: type the app's name exactly as gloss sees it
    // (usually the name in the app menu). Existing entries and the quick
    // "current app" action above stay untouched.
    const addRow = document.createElement("div");
    addRow.className = "disabled-programs-add";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "App name, e.g. Slack";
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
