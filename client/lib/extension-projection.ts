// Serialized trusted renderer. Extension JavaScript is never sent to this frame.
function projection(channel: string) {
  const send = (value: object) => parent.postMessage({ channel, ...value }, "*");
  const root = document.getElementById("projection")!;
  const style = document.getElementById("extension-style")!;
  const versions = new WeakMap<HTMLElement, { documentId: string; version: number }>();
  const nodes = new Map<string, HTMLElement>();
  let appliedSnapshotKey = "";
  const byId = (id: string) => nodes.get(id);
  const apply = (snapshot: any, target = root, cssTarget = style, depth = 0) => {
    const previousSnapshot = versions.get(target);
    if (depth > 16 || !snapshot || !Number.isSafeInteger(snapshot.version) || (previousSnapshot && previousSnapshot.documentId === snapshot.documentId && snapshot.version < previousSnapshot.version) || typeof snapshot.html !== "string" || snapshot.html.length > 2_097_152 || typeof snapshot.css !== "string") throw Error("Invalid extension DOM snapshot.");
    versions.set(target, { documentId: snapshot.documentId, version: snapshot.version });
    if (!depth) nodes.clear();
    nodes.set(snapshot.documentId, depth ? target : document.documentElement);
    nodes.set(snapshot.bodyId, target);
    const parsed = new DOMParser().parseFromString(snapshot.html, "text/html");
    for (const node of parsed.querySelectorAll("script,object,embed,base,link,meta,style")) node.remove();
    for (const node of parsed.querySelectorAll("*")) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || ["nonce", "srcdoc", "action", "formaction", "target", "srcset", "autofocus"].includes(name)
          || ["href", "xlink:href"].includes(name) && !attr.value.startsWith("#")
          || name === "src" && !/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(attr.value)) node.removeAttribute(attr.name);
      }
    }
    for (const frame of parsed.querySelectorAll("iframe")) {
      const placeholder = parsed.createElement("div");
      for (const attribute of [...frame.attributes]) placeholder.setAttribute(attribute.name, attribute.value);
      placeholder.setAttribute("data-st-frame", "");
      frame.replaceWith(placeholder);
    }
    // Reconcile stable VM node IDs so typing, selection, focus and DOM-local
    // scroll positions survive server updates without replaying browser events.
    const previous = new Map([...target.querySelectorAll("[data-st-node]")].map(node => [node.getAttribute("data-st-node"), node]));
    const materialize = (incoming: Node): Node => {
      if (!(incoming instanceof Element)) return incoming.cloneNode();
      const id = incoming.getAttribute("data-st-node");
      let node = id ? previous.get(id) : undefined;
      if (!node || node.tagName !== incoming.tagName || node.namespaceURI !== incoming.namespaceURI) node = incoming.cloneNode() as Element;
      for (const attr of [...node.attributes]) if (!incoming.hasAttribute(attr.name)) node.removeAttribute(attr.name);
      for (const attr of [...incoming.attributes]) if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
      const children = [...incoming.childNodes].map(materialize);
      for (let index = 0; index < children.length; index++) if (node.childNodes[index] !== children[index]) node.insertBefore(children[index], node.childNodes[index] ?? null);
      while (node.childNodes.length > children.length) node.lastChild!.remove();
      if (node instanceof HTMLInputElement && incoming instanceof HTMLInputElement) {
        if (node !== document.activeElement) node.value = incoming.value;
        node.checked = incoming.hasAttribute("checked");
      }
      if (node instanceof HTMLTextAreaElement && node !== document.activeElement) node.value = incoming.textContent ?? "";
      if (id) nodes.set(id, node as HTMLElement);
      return node;
    };
    const children = [...parsed.body.childNodes].map(materialize);
    for (let index = 0; index < children.length; index++) if (target.childNodes[index] !== children[index]) target.insertBefore(children[index], target.childNodes[index] ?? null);
    while (target.childNodes.length > children.length) target.lastChild!.remove();
    cssTarget.textContent = snapshot.css;
    if (Array.isArray(snapshot.frames)) for (const frame of snapshot.frames) {
      const host = nodes.get(frame.node);
      if (!host?.hasAttribute("data-st-frame")) continue;
      let shadow = host.shadowRoot;
      if (!shadow) {
        shadow = host.attachShadow({ mode: "open" });
        shadow.append(document.createElement("style"), document.createElement("div"));
        attachEvents(shadow);
      }
      apply(frame.snapshot, shadow.children[1] as HTMLElement, shadow.children[0] as HTMLElement, depth + 1);
    }
  };
  let applying = false;
  const resizeObservers = new Map<number, ResizeObserver>();
  window.addEventListener("message", event => {
    if (event.source !== parent || event.data?.channel !== channel) return;
    const data = event.data;
    try {
      if (data.type === "dom") {
        applying = true;
        try { apply(data); appliedSnapshotKey = typeof data.snapshotKey === "string" ? data.snapshotKey : ""; }
        finally { applying = false; }
        return;
      }
      if (data.type !== "browser") return;
      const snapshotKey = typeof data.snapshotKey === "string" && /^[a-f0-9]{64}$/.test(data.snapshotKey) ? data.snapshotKey : "";
      if (data.snapshotRef !== undefined) {
        if (!snapshotKey || data.snapshotRef !== snapshotKey || appliedSnapshotKey !== snapshotKey || data.snapshot !== undefined) throw Error("Referenced extension DOM snapshot is unavailable.");
      } else {
        if (!data.snapshot) throw Error("Extension DOM snapshot is missing.");
        applying = true;
        try {
          if (!snapshotKey || snapshotKey !== appliedSnapshotKey) apply(data.snapshot);
          appliedSnapshotKey = snapshotKey;
        } finally { applying = false; }
      }
      const node = data.node === null ? null : byId(data.node);
      let value: unknown;
      if (data.method === "rect") {
        if (!node) throw Error("The requested DOM node is unavailable.");
        const rect = node.getBoundingClientRect();
        value = Object.fromEntries(["x", "y", "width", "height", "top", "left", "right", "bottom"].map(key => [key, rect[key as keyof DOMRect]]));
      } else if (data.method === "computed-style") {
        if (!node) throw Error("The requested DOM node is unavailable.");
        const computed = getComputedStyle(node);
        const values: Record<string, string> = {};
        for (const key of computed) {
          values[key] = computed.getPropertyValue(key);
          values[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = values[key];
        }
        value = values;
      } else if (["focus", "blur", "scrollIntoView"].includes(data.method)) {
        if (!node) throw Error("The requested DOM node is unavailable.");
        node[data.method as "focus" | "blur" | "scrollIntoView"](); value = null;
      } else if (["observe-resize", "unobserve-resize", "disconnect-resize"].includes(data.method)) {
        const id = data.args?.observer;
        if (!Number.isSafeInteger(id) || id < 1) throw Error("Invalid resize observer.");
        let observer = resizeObservers.get(id);
        if (data.method === "observe-resize") {
          if (!node) throw Error("Resize target unavailable.");
          if (!observer) {
            if (resizeObservers.size >= 128) throw Error("Resize observer limit exceeded.");
            observer = new ResizeObserver(entries => send({ type: "resize", observer: id, entries: entries.slice(0, 1024).map(entry => ({
              node: (entry.target as HTMLElement).dataset.stNode,
              contentRect: Object.fromEntries(["x", "y", "width", "height", "top", "right", "bottom", "left"].map(key => [key, entry.contentRect[key as keyof DOMRectReadOnly]])),
              ...Object.fromEntries(["borderBoxSize", "contentBoxSize", "devicePixelContentBoxSize"].map(key => [key, Array.from(entry[key as keyof ResizeObserverEntry] as readonly ResizeObserverSize[] ?? []).map(size => ({ inlineSize: size.inlineSize, blockSize: size.blockSize }))])),
            })) }));
            resizeObservers.set(id, observer);
          }
          observer.observe(node, { box: data.args.box });
        } else if (data.method === "unobserve-resize") { if (node) observer?.unobserve(node); }
        else { observer?.disconnect(); resizeObservers.delete(id); }
        value = null;
      } else if (["alert", "confirm", "prompt"].includes(data.method)) throw Error("Browser modal dialogs are unavailable in this sandbox. Use the extension Popup API.");
      else throw Error("Unsupported browser operation.");
      send({ type: "browser-result", id: data.id, ok: true, value, ...(snapshotKey ? { snapshotKey } : {}) });
    } catch (error) {
      if (data.type === "browser") send({ type: "browser-result", id: data.id, ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof data.snapshotKey === "string" ? { snapshotKey: data.snapshotKey } : {}) });
      else send({ type: "diagnostic", message: error instanceof Error ? error.message : String(error) });
    }
  });
  function attachEvents(eventRoot: HTMLElement | ShadowRoot) {
  for (const type of ["click", "input", "change", "keydown", "keyup", "focus", "blur", "submit", "pointerdown", "pointerup"]) {
    eventRoot.addEventListener(type, event => {
      const origin = event.composedPath().find(node => node instanceof ShadowRoot) ?? root;
      if (origin !== eventRoot) return;
      if (type === "submit" || type === "click" && (event.target as Element)?.closest("a")) event.preventDefault();
      if (applying) return;
      const target = (event.target as Element)?.closest<HTMLElement>("[data-st-node]");
      if (!target) return;
      const data: Record<string, unknown> = { type: "event", event: type, node: target.dataset.stNode };
      for (const key of ["value", "checked", "selectedIndex"]) if (key in target) data[key] = (target as any)[key];
      for (const key of ["key", "code", "button", "buttons", "clientX", "clientY", "ctrlKey", "altKey", "shiftKey", "metaKey"]) if (key in event) data[key] = (event as any)[key];
      send(data);
    }, true);
  }
  }
  attachEvents(root);
  send({ type: "projection-ready" });
}

export function extensionProjectionDocument(channel: string, nonce: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style>html{color-scheme:dark}body{margin:16px;background:#0a0a0a;color:#ededed;font:14px system-ui;line-height:1.5}input,select,textarea,button{font:inherit;color:inherit;background:#171717;border:1px solid #555;padding:6px;max-width:100%;box-sizing:border-box}textarea{width:100%}.flex-container{display:flex;gap:8px;flex-wrap:wrap}.flexFlowColumn{flex-direction:column}.displayNone{display:none}.inline-drawer-content{padding:8px 0}label{display:block}button{cursor:pointer}:focus-visible{outline:2px solid #a1a1a1}</style><style id="extension-style"></style></head><body><div id="projection"></div><script nonce="${nonce}">(${projection.toString()})(${JSON.stringify(channel)});</script></body></html>`;
}
