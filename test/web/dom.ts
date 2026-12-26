// Just enough of a DOM for react-dom/client to render into, so tests can see
// what only a client render does, such as an error boundary catching. Server
// rendering never runs error boundaries. No new dependency for one test file.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(public nodeType: number, public nodeName: string, public ownerDocument: unknown) {}
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    // As in a browser, a removed element that had the focus leaves it on the page body.
    const doc = this.ownerDocument as { activeElement: FakeNode | null };
    for (let node = doc.activeElement; node; node = node.parentNode) if (node === child) doc.activeElement = null;
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(new FakeText(text, this.ownerDocument));
  }
  addEventListener() {}
  removeEventListener() {}
}

class FakeText extends FakeNode {
  constructor(public data: string, doc: unknown) {
    super(3, "#text", doc);
  }
  override get textContent() {
    return this.data;
  }
  override set textContent(text: string) {
    this.data = text;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(text: string) {
    this.data = text;
  }
}

// React sets a custom property (a theme's "--bg") through setProperty, and the theme applier removes one.
class FakeStyle {
  [name: string]: unknown;
  setProperty(name: string, value: string) {
    this[name] = value;
  }
  removeProperty(name: string) {
    delete this[name];
  }
}

class FakeElement extends FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = new FakeStyle();
  attributes: Record<string, string> = {};
  constructor(public tagName: string, doc: unknown) {
    super(1, tagName.toUpperCase(), doc);
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  scrollIntoView() {}
  // Only the [name="value"] selector, which the shell asks for, and .class,
  // which a chat's in-place history asks for.
  closest(selector: string): FakeElement | null {
    const [, name, value] = selector.match(/^\[([\w-]+)="([^"]*)"\]$/) ?? [];
    const className = selector.match(/^\.([\w-]+)$/)?.[1];
    const matches = (element: FakeElement) => (className ? String(element.attributes.class).split(" ").includes(className) : element.attributes[name!] === value);
    for (let node: FakeNode | null = this; node; node = node.parentNode) {
      if (node instanceof FakeElement && matches(node)) return node;
    }
    return null;
  }
  // Focus moves only to an element on the page, as in a browser, where
  // focusing a removed element does nothing.
  focus() {
    let top: FakeNode = this;
    while (top.parentNode) top = top.parentNode;
    const doc = this.ownerDocument as { page: FakeNode; activeElement: FakeNode | null };
    if (top === doc.page) doc.activeElement = this;
  }
  // React reads a <select>'s options to mark the chosen one.
  get options(): FakeNode[] {
    return this.childNodes.filter((child) => child.nodeName === "OPTION");
  }
}

// Installs the fake globals and returns a container plus a function that
// removes them again, so other test files see no DOM.
export function installDom(): { container: any; uninstall(): void } {
  const doc: any = { nodeType: 9, activeElement: null, addEventListener() {}, removeEventListener() {} };
  doc.createElement = (tag: string) => new FakeElement(tag, doc);
  doc.createElementNS = (_namespace: string, tag: string) => new FakeElement(tag, doc);
  doc.createTextNode = (text: string) => new FakeText(text, doc);
  doc.documentElement = new FakeElement("html", doc);
  const globals = globalThis as any;
  Object.assign(globals, { document: doc, window: globalThis, IS_REACT_ACT_ENVIRONMENT: true, HTMLIFrameElement: class {} });
  doc.page = new FakeElement("div", doc);
  return {
    container: doc.page,
    uninstall() {
      for (const name of ["document", "window", "IS_REACT_ACT_ENVIRONMENT", "HTMLIFrameElement"]) delete globals[name];
    },
  };
}
