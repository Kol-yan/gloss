// Settings list of the programs where gloss is off. The settings screen owns
// storage and passes the current list in; this component only edits it and
// reports the new value through onChange.

export interface DisabledProgramsOptions {
  container: HTMLElement;
  disabledPrograms: readonly string[];
  /** The program in front of the person right now, when the app knows it. */
  currentProgram: string | null;
  onChange: (programs: string[]) => void;
}

let fieldCount = 0;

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
      empty.textContent = "No programs turned off. gloss checks everywhere.";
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
        remove.textContent = "Remove";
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

    const form = document.createElement("form");
    form.className = "disabled-programs-form";
    form.noValidate = true;

    fieldCount += 1;
    const fieldId = `disabled-programs-name-${fieldCount}`;

    const label = document.createElement("label");
    label.htmlFor = fieldId;
    label.textContent = "Add a program";

    const input = document.createElement("input");
    input.id = fieldId;
    input.type = "text";
    input.name = "program";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "Program name";

    const add = document.createElement("button");
    add.type = "submit";
    add.textContent = "Add";
    add.disabled = true;
    input.addEventListener("input", () => {
      add.disabled = input.value.trim() === "";
    });

    form.append(label, input, add);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      addProgram(input.value);
    });
    children.push(form);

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
