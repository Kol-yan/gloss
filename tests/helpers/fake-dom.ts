// A tiny fake DOM for tests of the shared suggestion renderers and the
// desktop windows built on them: nodes, attributes, listeners and text, with
// the three document factory calls the renderers use.

type Listener = (event: FakeEvent) => void;

export type FakeEvent = {
  defaultPrevented: boolean;
  preventDefault(): void;
};

export class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  text = "";
  disabled = false;
  title = "";
  dataset: Record<string, string> = {};
  hidden = false;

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

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) as string) : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }

  append(...nodes: Array<El | string>): void {
    this.children.push(...nodes);
  }

  removeChild(node: El): void {
    this.children = this.children.filter((child) => child !== node);
  }

  insertBefore(node: El, next: El): void {
    this.children.splice(this.children.indexOf(next), 0, node);
  }

  replaceChildren(...nodes: Array<El | string>): void {
    this.children = [...nodes];
    this.text = "";
  }

  fire(type: string): FakeEvent {
    const event: FakeEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return event;
  }

  classNames(): string[] {
    return (this.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
  }

  queryAll(selector: string): El[] {
    const found: El[] = [];
    const attr = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/u);
    const matches = (node: El): boolean => {
      if (selector.startsWith(".")) return node.classNames().includes(selector.slice(1));
      if (attr) {
        if (!node.attributes.has(attr[1])) return false;
        return attr[2] === undefined || node.attributes.get(attr[1]) === attr[2];
      }
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (child instanceof El) {
          if (matches(child)) found.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }
}

export function installDocument(): void {
  const doc = {
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (value: string) => value,
  };
  (globalThis as Record<string, unknown>).document = doc;
}


