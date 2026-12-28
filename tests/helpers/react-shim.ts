/* eslint-disable react-hooks/exhaustive-deps -- the hooks here are plain functions */
// A small stand-in for React's hooks: the test environment has no DOM renderer,
// so one component is called as a function until its state settles. Children are
// not drawn; a test reads their props from the returned element tree.
type Cell = { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) };

let cells: Cell[] = [];
let index = 0;
let changed = false;
let effects: Array<() => void> = [];

const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((item, at) => Object.is(item, b[at]));

function cell(create: () => Cell): Cell {
  const at = index++;
  cells[at] ??= create();
  return cells[at];
}

function useEffect(run: () => void | (() => void), deps?: readonly unknown[]): void {
  const own = cell(() => ({}));
  if (same(own.deps, deps)) return;
  own.deps = deps;
  effects.push(() => {
    own.cleanup?.();
    own.cleanup = run();
  });
}

function useMemo<T>(create: () => T, deps?: readonly unknown[]): T {
  const own = cell(() => ({}));
  if (!same(own.deps, deps)) {
    own.value = create();
    own.deps = deps;
  }
  return own.value as T;
}

function useReducer<S, A>(reduce: (state: S, action: A) => S, initial: S, init?: (value: S) => S) {
  const own = cell(() => ({ value: init ? init(initial) : initial }));
  const dispatch = useMemo(() => (action: A) => {
    const next = reduce(own.value as S, action);
    if (!Object.is(next, own.value)) changed = true;
    own.value = next;
  }, []);
  return [own.value as S, dispatch] as const;
}

function useState<S>(initial: S | (() => S)) {
  const own = cell(() => ({ value: typeof initial === "function" ? (initial as () => S)() : initial }));
  const set = useMemo(() => (next: S | ((current: S) => S)) => {
    const value = typeof next === "function" ? (next as (current: S) => S)(own.value as S) : next;
    if (!Object.is(value, own.value)) changed = true;
    own.value = value;
  }, []);
  return [own.value as S, set] as const;
}

export const reactShim = {
  useEffect,
  useLayoutEffect: useEffect,
  useMemo,
  useReducer,
  useState,
  useCallback: <T>(callback: T, deps?: readonly unknown[]) => useMemo(() => callback, deps),
  useRef: <T>(initial: T) => cell(() => ({ value: { current: initial } })).value as { current: T },
  useSyncExternalStore: <T>(subscribe: (change: () => void) => () => void, read: () => T) => {
    useEffect(() => subscribe(() => { changed = true; }), [subscribe]);
    return read();
  },
};

/** Draws again and runs effects until nothing changes any more. */
export function settle<T>(draw: () => T, attach: (tree: T) => void): T {
  for (let round = 0; round < 50; round += 1) {
    changed = false;
    index = 0;
    const tree = draw();
    attach(tree);
    const due = effects;
    effects = [];
    for (const run of due) run();
    if (!changed) return tree;
  }
  throw new Error("The component never settled.");
}

export function unmount(): void {
  for (const own of cells) own.cleanup?.();
  cells = [];
  effects = [];
}
