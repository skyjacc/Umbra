// Node 25+ ships its own global `localStorage`. Without --localstorage-file it is an empty object
// with no Storage methods, and Vitest's jsdom environment leaves an existing global alone — so the
// tests would talk to Node's stub instead of the DOM's. Point the global at jsdom explicitly.
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;
if (dom) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
}

export {};
