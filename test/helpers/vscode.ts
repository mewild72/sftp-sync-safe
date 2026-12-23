// Minimal stand-in for the 'vscode' module in unit tests. Extend as UI tests need.
export const window = {};
export const workspace = {};
export const commands = {};
export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  event = (l: (e: T) => void) => { this.listeners.push(l); return { dispose: () => {} }; };
  fire(e: T) { for (const l of this.listeners) l(e); }
  dispose() { this.listeners = []; }
}
