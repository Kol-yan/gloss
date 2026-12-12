// Minimal DOM shim for the Mac card renderer in Node: elements with
// children, text, attributes and listeners, plus HTML serialization so the
// headless shot harness can feed the exact production markup to Chromium.
// Mirrors the shape tests/desktop-card-checking.test.ts uses.
export class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, (...args: unknown[]) => void>();
  text = "";
  classParts: string[] = [];
  disabled = false;

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof El).length;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }

  classNames(): string[] {
    return [...this.classParts, ...(this.attributes.get("class") ?? "").split(" ").filter(Boolean)];
  }

  get classList(): { add(name: string): void; contains(name: string): boolean } {
    return {
      add: (name: string) => {
        if (!this.classParts.includes(name)) this.classParts.push(name);
      },
      contains: (name: string) => this.classNames().includes(name),
    };
  }

  setAttribute(name: string, value: string): void {
    if (name === "class") this.classParts = String(value).split(" ").filter(Boolean);
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(type, listener);
  }

  parent: El | null = null;

  append(...nodes: Array<El | string>): void {
    for (const node of nodes) if (node instanceof El) node.parent = this;
    this.children.push(...nodes);
  }

  remove(): void {
    const siblings = this.parent?.children;
    const index = siblings ? siblings.indexOf(this) : -1;
    if (siblings && index >= 0) siblings.splice(index, 1);
    this.parent = null;
  }

  prepend(...nodes: Array<El | string>): void {
    this.children.unshift(...nodes);
  }

  replaceChildren(...nodes: Array<El | string>): void {
    this.children = [...nodes];
    this.text = "";
  }

  queryAll(selector: string): El[] {
    const found: El[] = [];
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        const classes = child.classNames();
        if (selector.startsWith(".") && !selector.includes("[") && classes.includes(selector.slice(1))) found.push(child);
        else if (selector.includes("[data-focus")) {
          const want = selector.match(/data-focus="([^"]+)"/)?.[1];
          if (child.attributes.get("data-focus") === want) found.push(child);
        } else if (/^[a-z]+$/i.test(selector) && child.tagName === selector.toUpperCase()) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function toHtml(node: El | string): string {
  if (typeof node === "string") return escapeHtml(node);
  const tag = node.tagName.toLowerCase();
  const attrs = [...node.attributes.entries()].map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join("");
  const body = escapeHtml(node.text) + node.children.map(toHtml).join("");
  return `<${tag}${attrs}>${body}</${tag}>`;
}

export function installCardDom(): El {
  const doc = {
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => text,
  };
  (globalThis as Record<string, unknown>).document = doc;
  return new El("div");
}
