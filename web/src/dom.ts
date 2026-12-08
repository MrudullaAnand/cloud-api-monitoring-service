// The ONLY way this app creates HTML: real DOM elements whose text is set with text nodes.
// We never use innerHTML, so a check name like "<img src=x onerror=alert(1)>" is shown as those
// characters and never becomes an element. h() also refuses "on..." attributes and unsafe links.

export type Child = Node | string | number | null | undefined | false;
export type Attrs = Record<string, string | number | boolean | null | undefined>;

const BLOCKED_ATTRIBUTES = new Set(["style", "srcdoc", "innerhtml", "outerhtml"]);
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction"]);

/** h("p", { class: "note" }, "Hello ", h("strong", {}, name)) */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  setAttributes(element, attrs);
  append(element, ...children);
  return element;
}

/** Same as h() for SVG elements (used by the response-time chart). */
export function svg(tag: string, attrs: Attrs = {}, ...children: Child[]): SVGElement {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  setAttributes(element, attrs);
  append(element, ...children);
  return element;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    // Strings become TEXT nodes: the browser never parses them as HTML.
    parent.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
}

function setAttributes(element: Element, attrs: Attrs): void {
  for (const [name, value] of Object.entries(attrs)) {
    const lower = name.toLowerCase();
    if (lower.startsWith("on") || BLOCKED_ATTRIBUTES.has(lower)) throw new Error(`h(): attribute "${name}" is not allowed`);
    if (value === null || value === undefined || value === false) continue;
    const text = value === true ? "" : String(value);
    if (URL_ATTRIBUTES.has(lower) && !isSafeUrl(text)) throw new Error(`h(): unsafe URL in "${name}"`);
    element.setAttribute(name, text);
  }
}

/** Links may point inside the app (#/...) or to http(s) addresses. Never javascript: or data:. */
export function isSafeUrl(url: string): boolean {
  if (url.startsWith("#") || url.startsWith("/")) return !url.startsWith("//");
  try {
    const protocol = new URL(url).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** Removes all children and adds the new ones. */
export function replaceChildren(parent: Element, ...children: Child[]): void {
  parent.replaceChildren();
  append(parent, ...children);
}

/** A <button type="button"> with a click handler. */
export function button(label: string, onClick: (event: MouseEvent) => void, attrs: Attrs = {}): HTMLButtonElement {
  const el = h("button", { type: "button", ...attrs }, label);
  el.addEventListener("click", onClick);
  return el;
}

/** A link inside the app, e.g. link("#/checks/abc", "My check"). */
export function link(href: string, label: Child, attrs: Attrs = {}): HTMLAnchorElement {
  return h("a", { href, ...attrs }, label);
}

/** Asks "are you sure?" in an accessible modal <dialog>. Resolves true only on the confirm button. */
export function confirmDialog(message: string, confirmLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    const cancel = h("button", { type: "button", class: "secondary" }, "Cancel");
    const confirm = h("button", { type: "button", class: "danger" }, confirmLabel);
    const dialog = h(
      "dialog",
      { "aria-labelledby": "confirm-title" },
      h("h2", { id: "confirm-title" }, "Please confirm"),
      h("p", {}, message),
      h("div", { class: "actions" }, cancel, confirm),
    );
    let answer = false;
    cancel.addEventListener("click", () => dialog.close());
    confirm.addEventListener("click", () => {
      answer = true;
      dialog.close();
    });
    // "close" also fires when the user presses Escape.
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    cancel.focus(); // the safe choice has focus, so Enter by accident does not delete
  });
}
