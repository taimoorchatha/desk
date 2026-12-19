// A terminal's ring of recent output plus the few facts a reattaching page must be told
// (docs/spec/terminal.md, decision 4). Pure. Offsets count bytes since the terminal began.

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;

// The private modes a reattached page needs set again. 25 (cursor visible) starts on.
// Mouse reporting (9, 1000, 1002, 1003) is not here: it is one value, see Screen.mouse.
export const TRACKED_MODES = [1, 25, 1004, 1006, 2004];
const MOUSE_MODES = [9, 1000, 1002, 1003];
const ALTERNATE_SCREEN_MODES = [1049, 1047, 47];
const MAX_TITLE_CHARS = 100;
const MAX_OSC_BYTES = 410; // "0;" plus 100 characters of up to 4 bytes
const MAX_CSI_PARAMS = 64;
const decoder = new TextDecoder();

export class Screen {
  readonly modes = new Set<number>([25]);
  title = "";
  // Like xterm.js, one protocol at a time: setting one replaces the last, resetting any turns reporting off (0).
  mouse = 0;
  inAlternateScreen = false;
  end = 0;
  // Where each alternate-screen stretch began and ended (null: still in it), oldest first.
  readonly stretches: { start: number; end: number | null }[] = [];

  private readonly ring: Uint8Array;
  private state: "ground" | "esc" | "csi" | "osc" | "oscEsc" = "ground";
  private sequenceStart = 0;
  private csiParams = "";
  // Set when a sequence ran past MAX_CSI_PARAMS: it is not a mode change we could read.
  private csiTooLong = false;
  private oscBytes: number[] = [];

  constructor(private readonly capacity: number) {
    this.ring = new Uint8Array(capacity);
  }

  get start(): number {
    return Math.max(0, this.end - this.capacity);
  }

  // Where live output must continue after a resync. It is `end`, unless the last chunk stopped inside an
  // escape sequence: that sequence is then left out of the resync and sent whole, from its first byte.
  get resumeAt(): number {
    const isMidSequence = this.state !== "ground" && this.sequenceStart >= this.start;
    return isMidSequence ? this.sequenceStart : this.end;
  }

  write(chunk: Uint8Array): void {
    this.scan(chunk, this.end);
    const tail = chunk.length > this.capacity ? chunk.subarray(chunk.length - this.capacity) : chunk;
    const at = (this.end + chunk.length - tail.length) % this.capacity;
    const beforeWrap = Math.min(tail.length, this.capacity - at);
    this.ring.set(tail.subarray(0, beforeWrap), at);
    this.ring.set(tail.subarray(beforeWrap), 0);
    this.end += chunk.length;
    const stillNeeded = this.stretches.findIndex((s) => s.end === null || s.end > this.start);
    this.stretches.splice(0, stillNeeded === -1 ? this.stretches.length : stillNeeded);
  }

  // At most `max` bytes from `from`. The caller checks `from >= start`; older bytes are gone.
  read(from: number, max: number): Uint8Array {
    const first = Math.max(from, this.start);
    const out = new Uint8Array(Math.max(0, Math.min(this.end - first, max)));
    const at = first % this.capacity;
    const beforeWrap = Math.min(out.length, this.capacity - at);
    out.set(this.ring.subarray(at, at + beforeWrap), 0);
    out.set(this.ring.subarray(0, out.length - beforeWrap), beforeWrap);
    return out;
  }

  private scan(chunk: Uint8Array, base: number): void {
    let i = 0;
    while (i < chunk.length) {
      if (this.state !== "ground") {
        this.step(chunk[i]!, base + i);
        i++;
        continue;
      }
      const next = chunk.indexOf(ESC, i);
      if (next === -1) return;
      this.sequenceStart = base + next;
      this.state = "esc";
      i = next + 1;
    }
  }

  private step(byte: number, offset: number): void {
    if (this.state === "oscEsc") {
      if (byte === 0x5c) return this.finishOsc(); // "ESC \" ends a string
      this.sequenceStart = offset - 1;
      this.state = "esc";
    }
    if (byte === ESC && this.state !== "osc") {
      this.sequenceStart = offset;
      this.state = "esc";
    } else if (this.state === "esc") this.stepEsc(byte, offset);
    else if (this.state === "csi") this.stepCsi(byte, offset);
    else this.stepOsc(byte);
  }

  private stepEsc(byte: number, offset: number): void {
    this.csiParams = "";
    this.csiTooLong = false;
    this.oscBytes = [];
    this.state = byte === 0x5b ? "csi" : byte === 0x5d ? "osc" : "ground";
    if (byte === 0x63) this.fullReset(offset + 1);
  }

  private stepCsi(byte: number, offset: number): void {
    if (byte === CAN || byte === SUB) this.state = "ground";
    else if (byte >= 0x20 && byte <= 0x3f) {
      if (this.csiParams.length < MAX_CSI_PARAMS) this.csiParams += String.fromCharCode(byte);
      else this.csiTooLong = true;
    } else if (byte >= 0x40) {
      this.state = "ground";
      if (byte === 0x68 || byte === 0x6c) this.applyPrivateModes(this.csiParams, byte === 0x68, offset + 1);
    }
  }

  private stepOsc(byte: number): void {
    if (byte === ESC) this.state = "oscEsc";
    else if (byte === BEL) this.finishOsc();
    else if (byte === CAN || byte === SUB) this.state = "ground";
    else if (this.oscBytes.length < MAX_OSC_BYTES) this.oscBytes.push(byte);
  }

  private finishOsc(): void {
    this.state = "ground";
    const [kind, semicolon] = this.oscBytes;
    const isTitle = (kind === 0x30 || kind === 0x32) && semicolon === 0x3b;
    if (!isTitle) return;
    const text = decoder.decode(Uint8Array.from(this.oscBytes.slice(2)));
    this.title = Array.from(text).slice(0, MAX_TITLE_CHARS).join("");
  }

  private applyPrivateModes(params: string, on: boolean, sequenceEnd: number): void {
    if (this.csiTooLong || !/^\?[0-9;]*$/.test(params)) return;
    for (const text of params.slice(1).split(";")) {
      const mode = Number(text);
      if (ALTERNATE_SCREEN_MODES.includes(mode)) this.switchScreen(on, sequenceEnd);
      else if (MOUSE_MODES.includes(mode)) this.mouse = on ? mode : 0;
      else if (TRACKED_MODES.includes(mode) && on) this.modes.add(mode);
      else this.modes.delete(mode);
    }
  }

  private switchScreen(toAlternate: boolean, sequenceEnd: number): void {
    if (toAlternate === this.inAlternateScreen) return;
    this.inAlternateScreen = toAlternate;
    if (toAlternate) this.stretches.push({ start: this.sequenceStart, end: null });
    else this.stretches[this.stretches.length - 1]!.end = sequenceEnd;
  }

  private fullReset(sequenceEnd: number): void {
    this.modes.clear();
    this.modes.add(25);
    this.mouse = 0;
    this.switchScreen(false, sequenceEnd);
  }
}

// What a page that just attached needs to look like the terminal now. The caller
// continues live output from `screen.resumeAt` and, if `inAlternateScreen`, nudges the
// PTY's size so the full-screen program redraws.
export function buildResync(screen: Screen): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [encoder.encode("\x1bc")];
  for (const [from, to] of visibleRanges(screen)) parts.push(screen.read(from, to - from));
  // Resetting 1002 or 1003 would also switch off a 1000 set just before it, so reset once, then set the one in use.
  parts.push(encoder.encode(`\x1b[?1000l${screen.mouse ? `\x1b[?${screen.mouse}h` : ""}`));
  for (const mode of TRACKED_MODES) {
    parts.push(encoder.encode(`\x1b[?${mode}${screen.modes.has(mode) ? "h" : "l"}`));
  }
  if (screen.inAlternateScreen) parts.push(encoder.encode("\x1b[?1049h"));

  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// The ring minus every alternate-screen stretch, and minus a first line the ring has cut in half.
function visibleRanges(screen: Screen): [number, number][] {
  const ranges: [number, number][] = [];
  const stop = screen.resumeAt;
  let at = screen.start;
  for (const stretch of screen.stretches) {
    if (stretch.start > at) ranges.push([at, stretch.start]);
    at = Math.max(at, stretch.end ?? screen.end);
  }
  if (at < stop) ranges.push([at, stop]);

  const first = ranges[0];
  const firstLineIsCut = screen.start > 0 && first !== undefined && first[0] === screen.start;
  if (!firstLineIsCut) return ranges;
  const lineBreak = screen.read(first[0], first[1] - first[0]).indexOf(0x0a);
  if (lineBreak === -1) return ranges.slice(1);
  first[0] += lineBreak + 1;
  return ranges;
}
