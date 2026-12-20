// A stand-in for xterm.js's Terminal, for the terminal view's tests: it keeps
// what the view hands it (options, addons, handlers) so a test can drive them.
export class FakeTerm {
  static all: FakeTerm[] = [];
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  unicode = { activeVersion: "6" };
  element: unknown = null;
  focused = false;
  disposed = false;
  writes: number[] = [];
  modes = { bracketedPasteMode: false, applicationCursorKeysMode: false };
  keyHandler: ((event: unknown) => boolean) | null = null;
  // The screen box's listeners, which the fake DOM doesn't keep.
  boxListeners = new Map<string, (event: unknown) => void>();
  onDataHandler: (data: string) => void = () => {};
  // What the output rules (osc.ts) subscribe to.
  titleHandler: (title: string) => void = () => {};
  bellHandler: () => void = () => {};
  oscHandlers = new Map<number, (data: string) => boolean>();
  addons: unknown[] = [];
  parser = {
    registerOscHandler: (ident: number, handler: (data: string) => boolean) => {
      this.oscHandlers.set(ident, handler);
      return { dispose: () => this.oscHandlers.delete(ident) };
    },
  };
  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeTerm.all.push(this);
  }
  loadAddon(addon: unknown) {
    this.addons.push(addon);
  }
  onTitleChange(handler: (title: string) => void) {
    this.titleHandler = handler;
    return { dispose() {} };
  }
  onBell(handler: () => void) {
    this.bellHandler = handler;
    return { dispose() {} };
  }
  open(element: any) {
    this.element = element;
    element.addEventListener = (type: string, run: (event: unknown) => void) => this.boxListeners.set(type, run);
  }
  // As xterm.js does, a paste reaches the program through onData.
  paste(data: string) {
    this.onDataHandler(data);
  }
  onData(handler: (data: string) => void) {
    this.onDataHandler = handler;
  }
  // As xterm.js does, input reaches the program through onData too.
  input(data: string) {
    this.onDataHandler(data);
  }
  onBinary() {}
  attachCustomKeyEventHandler(handler: (event: unknown) => boolean) {
    this.keyHandler = handler;
  }
  focus() {
    this.focused = true;
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  write(bytes: Uint8Array, done: () => void) {
    this.writes.push(bytes.length);
    done();
  }
  dispose() {
    this.disposed = true;
  }
}

// The addons the view loads. mock.module is global to the test process and the
// view loads xterm.js once, so every test file that mounts the view shares
// these, or whichever file loads first would decide how the others behave.
// The grid the fit addon would measure in the box.
export const fit: { proposed: { cols: number; rows: number } | undefined } = { proposed: { cols: 100, rows: 30 } };
export class FakeFit {
  proposeDimensions = () => fit.proposed;
}
export class FakeLinks {
  constructor(public open: unknown, public hooks: unknown) {}
}
