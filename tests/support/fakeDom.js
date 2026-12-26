// A minimal DOM for tests (no dependencies). Not a test file.
//
// It implements only what the app uses: elements, text nodes, attributes,
// events with bubbling, focus, and form-control values. It can parse the
// app's own index.html (a small, well-formed subset of HTML).
//
// SAFETY GUARD: the HTML-parsing APIs (innerHTML, outerHTML,
// insertAdjacentHTML, document.write) throw, so no test can pass if the app
// uses them. There is no HTML parsing at runtime: every string the app adds
// stays text.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MemoryStorage, FakeLockManager } from "./memoryStorage.js";

const VOID = new Set(["meta", "link", "input", "br", "img", "hr"]);
const BOOLEAN_ATTRS = new Set(["hidden", "disabled", "novalidate", "selected", "checked"]);
const forbidden = (name) => () => {
    throw new Error(`TEST GUARD: ${name} is not allowed (user content must never be parsed as HTML)`);
};

class FakeEvent {
    constructor(type, { bubbles = true } = {}) {
        this.type = type;
        this.bubbles = bubbles;
        this.defaultPrevented = false;
        this.target = null;
        this.currentTarget = null;
        this.propagationStopped = false;
    }

    preventDefault() {
        this.defaultPrevented = true;
    }

    stopPropagation() {
        this.propagationStopped = true;
    }
}

class FakeNode {
    constructor(doc) {
        this.ownerDocument = doc;
        this.parentNode = null;
        this.childNodes = [];
    }

    get children() {
        return this.childNodes.filter((n) => n instanceof FakeElement);
    }

    get textContent() {
        return this.childNodes.map((n) => n.textContent).join("");
    }

    set textContent(value) {
        this.replaceChildren();
        const text = String(value ?? "");
        if (text !== "") this.appendChild(this.ownerDocument.createTextNode(text));
    }

    appendChild(child) {
        if (!(child instanceof FakeNode)) throw new TypeError("appendChild needs a node");
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(typeof node === "string" ? this.ownerDocument.createTextNode(node) : node);
    }

    removeChild(child) {
        const index = this.childNodes.indexOf(child);
        if (index === -1) throw new Error("not a child");
        this.childNodes.splice(index, 1);
        child.parentNode = null;
        if (this.ownerDocument.activeElement && !this.ownerDocument.isConnected(this.ownerDocument.activeElement)) {
            this.ownerDocument.activeElement = this.ownerDocument.body;
        }
        return child;
    }

    replaceChildren(...nodes) {
        for (const child of this.childNodes.slice()) this.removeChild(child);
        this.append(...nodes);
    }

    remove() {
        this.parentNode?.removeChild(this);
    }
}

class FakeText extends FakeNode {
    constructor(doc, text) {
        super(doc);
        this.data = String(text);
    }

    get textContent() {
        return this.data;
    }

    set textContent(value) {
        this.data = String(value ?? "");
    }
}

export class FakeElement extends FakeNode {
    constructor(doc, tag) {
        super(doc);
        this.tagName = tag.toUpperCase();
        this.localName = tag.toLowerCase();
        this.attributes = new Map();
        this.listeners = new Map();
        this._value = null;
        this.focusCount = 0;
        this.style = {};
        for (const name of ["innerHTML", "outerHTML"]) {
            Object.defineProperty(this, name, { get: forbidden(name), set: forbidden(name) });
        }
        this.insertAdjacentHTML = forbidden("insertAdjacentHTML");
    }

    setAttribute(name, value) {
        name = String(name).toLowerCase();
        if (name.startsWith("on")) throw new Error(`TEST GUARD: event-handler attribute "${name}" set`);
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        const value = this.attributes.get(String(name).toLowerCase());
        return value === undefined ? null : value;
    }

    hasAttribute(name) {
        return this.attributes.has(String(name).toLowerCase());
    }

    removeAttribute(name) {
        this.attributes.delete(String(name).toLowerCase());
    }

    get id() {
        return this.getAttribute("id") ?? "";
    }

    get className() {
        return this.getAttribute("class") ?? "";
    }

    get hidden() {
        return this.hasAttribute("hidden");
    }

    set hidden(value) {
        if (value) this.setAttribute("hidden", "");
        else this.removeAttribute("hidden");
    }

    get disabled() {
        if (this.hasAttribute("disabled")) return true;
        // A control inside a disabled fieldset is disabled too.
        if (["INPUT", "SELECT", "BUTTON", "TEXTAREA"].includes(this.tagName)) {
            for (let n = this.parentNode; n instanceof FakeElement; n = n.parentNode) {
                if (n.tagName === "FIELDSET" && n.hasAttribute("disabled")) return true;
            }
        }
        return false;
    }

    set disabled(value) {
        if (value) this.setAttribute("disabled", "");
        else this.removeAttribute("disabled");
    }

    get value() {
        if (this.tagName === "SELECT") {
            if (this._value !== null) return this._value;
            const options = this.findAll((n) => n.tagName === "OPTION");
            const chosen = options.find((o) => o.hasAttribute("selected")) ?? options[0];
            return chosen ? chosen.getAttribute("value") ?? chosen.textContent : "";
        }
        if (this._value !== null) return this._value;
        return this.getAttribute("value") ?? "";
    }

    set value(v) {
        const text = String(v ?? "");
        if (this.tagName === "SELECT") {
            const options = this.findAll((n) => n.tagName === "OPTION").map((o) => o.getAttribute("value") ?? o.textContent);
            this._value = options.includes(text) ? text : "";
            return;
        }
        this._value = text;
    }

    addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(handler);
    }

    removeEventListener(type, handler) {
        const list = this.listeners.get(type) ?? [];
        const index = list.indexOf(handler);
        if (index !== -1) list.splice(index, 1);
    }

    dispatchEvent(event) {
        event.target = this;
        for (let node = this; node; node = node.parentNode) {
            event.currentTarget = node;
            for (const handler of (node.listeners?.get(event.type) ?? []).slice()) handler.call(node, event);
            if (!event.bubbles || event.propagationStopped) break;
        }
        return !event.defaultPrevented;
    }

    /** Like a real click: nothing happens on a disabled control; a submit button submits its form. */
    click() {
        if (this.disabled) return;
        if (this.tagName === "A" && this.download) {
            this.ownerDocument.clickedDownloads.push({ filename: this.download, href: this.href });
        }
        const event = new FakeEvent("click");
        const proceed = this.dispatchEvent(event);
        const type = (this.getAttribute("type") ?? "submit").toLowerCase();
        if (proceed && this.tagName === "BUTTON" && type === "submit") {
            const form = this.closestTag("FORM");
            if (form) form.submit();
        }
    }

    /** Submits the form as a browser would (fires a cancelable submit event). */
    submit() {
        return this.dispatchEvent(new FakeEvent("submit"));
    }

    focus() {
        if (this.disabled) return;
        this.ownerDocument.activeElement = this;
        this.focusCount += 1;
    }

    closestTag(tagName) {
        for (let n = this; n instanceof FakeElement; n = n.parentNode) if (n.tagName === tagName) return n;
        return null;
    }

    findAll(predicate) {
        const out = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (predicate(child)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }

    /** Test helper: elements matching { tag?, attr?: [name, value?] }. */
    query({ tag, attr } = {}) {
        return this.findAll((n) =>
            (!tag || n.tagName === tag.toUpperCase()) &&
            (!attr || (attr.length === 1 ? n.hasAttribute(attr[0]) : n.getAttribute(attr[0]) === attr[1]))
        );
    }
}

export class FakeDocument {
    constructor() {
        this.documentElement = new FakeElement(this, "html");
        this.head = null;
        this.body = null;
        this.activeElement = null;
        this.clickedDownloads = [];
        this.write = forbidden("document.write");
        this.writeln = forbidden("document.writeln");
    }

    createElement(tag) {
        return new FakeElement(this, tag);
    }

    createTextNode(text) {
        return new FakeText(this, text);
    }

    getElementById(id) {
        return this.documentElement.findAll((n) => n.id === id)[0] ?? null;
    }

    isConnected(node) {
        for (let n = node; n; n = n.parentNode) if (n === this.documentElement) return true;
        return false;
    }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", "#39": "'" };
const decode = (text) => text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => ENTITIES[name]);

/**
 * Parses the app's own markup into a FakeDocument. Handles the subset used by
 * index.html: elements, attributes, text, comments and the doctype.
 */
export function parseHtml(html) {
    const doc = new FakeDocument();
    const stack = [doc.documentElement];
    const tokens = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/gi;
    let match;
    let sawHtml = false;
    while ((match = tokens.exec(html)) !== null) {
        const [whole, closeTag, openTag, attrText, text] = match;
        const top = stack[stack.length - 1];
        if (whole.startsWith("<!")) continue;
        if (text !== undefined) {
            top.appendChild(doc.createTextNode(decode(text)));
        } else if (closeTag) {
            const name = closeTag.toUpperCase();
            if (name === "HTML") continue;
            while (stack.length > 1 && stack[stack.length - 1].tagName !== name) stack.pop();
            if (stack.length > 1) stack.pop();
        } else if (openTag) {
            const tag = openTag.toLowerCase();
            if (tag === "html") {
                sawHtml = true;
                for (const [name, value] of parseAttributes(attrText)) doc.documentElement.attributes.set(name, value);
                continue;
            }
            const element = doc.createElement(tag);
            for (const [name, value] of parseAttributes(attrText)) element.attributes.set(name, value);
            top.appendChild(element);
            if (tag === "head") doc.head = element;
            if (tag === "body") doc.body = element;
            if (!VOID.has(tag)) stack.push(element);
        }
    }
    if (!sawHtml || !doc.body) throw new Error("parseHtml: expected a complete document");
    doc.activeElement = doc.body;
    return doc;
}

function parseAttributes(text) {
    const out = [];
    const attr = /([^\s=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let match;
    while ((match = attr.exec(text ?? "")) !== null) {
        const name = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4];
        out.push([name, value === undefined ? (BOOLEAN_ATTRS.has(name) ? "" : "") : decode(value)]);
    }
    return out;
}

const here = dirname(fileURLToPath(import.meta.url));
export const INDEX_HTML_PATH = join(here, "..", "..", "index.html");

export function loadIndexHtml() {
    return readFileSync(INDEX_HTML_PATH, "utf8");
}

/** A fresh FakeDocument of the real index.html. */
export function indexDocument() {
    return parseHtml(loadIndexHtml());
}

/**
 * A window double: the real page, a MemoryStorage, a lock manager, and
 * recorded confirm dialogs, downloads and page reloads.
 */
export function fakeWindow({ storage = new MemoryStorage(), locks = new FakeLockManager(), confirm = () => true, storageThrows = null } = {}) {
    const doc = indexDocument();
    const listeners = new Map();
    const win = {
        document: doc,
        navigator: locks ? { locks } : {},
        confirms: [],
        downloads: [],
        reloads: 0,
        timers: [],
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        },
        removeEventListener(type, handler) {
            const list = listeners.get(type) ?? [];
            const index = list.indexOf(handler);
            if (index !== -1) list.splice(index, 1);
        },
        /** Simulates another tab changing `key` (fires the `storage` event here). */
        fireStorage(key) {
            for (const handler of (listeners.get("storage") ?? []).slice()) handler({ key });
        },
        listenerCount: (type) => (listeners.get(type) ?? []).length,
        confirm(text) {
            win.confirms.push(text);
            return confirm(text);
        },
        location: { reload: () => { win.reloads += 1; } },
        setTimeout(fn, ms) {
            win.timers.push(ms);
            return setTimeout(fn, 0);
        },
        Blob: class {
            constructor(parts, options) {
                this.parts = parts;
                this.type = options?.type;
            }
        },
        URL: {
            createObjectURL: (blob) => {
                win.downloads.push({ text: blob.parts.join(""), type: blob.type });
                return `blob:test-${win.downloads.length}`;
            },
            revokeObjectURL: () => {}
        }
    };
    Object.defineProperty(win, "localStorage", {
        get() {
            if (storageThrows) throw storageThrows();
            return storage;
        }
    });
    return win;
}

/**
 * Fires an event of `type` at `element`, as a browser would (bubbling,
 * cancelable). `props` adds fields such as key or isComposing.
 * @returns {boolean} false when a handler prevented the default action
 */
export function fireEvent(element, type, props = {}) {
    const event = Object.assign(new FakeEvent(type), props);
    return element.dispatchEvent(event);
}

/** Waits for pending promise callbacks and timers (the fake setTimeout runs at 0 ms). */
export async function settle(rounds = 5) {
    for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
