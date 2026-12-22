"use client";

import { useLayoutEffect, useRef } from "react";

const TAGS = new Set("a b blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strong sub sup table tbody td th thead tr ul".split(" "));
const DROP = new Set("audio base embed form iframe img input link math meta object script source style svg template video".split(" "));

/** The content island owns children; React owns its element and surrounding controls. */
export function MessageContent({ text, html, index, publication }: { text: string; html?: string; index?: number; publication: object }) {
  const node = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    if (typeof html !== "string") { element.textContent = text; return; }
    // Parse while inert, then strip every attribute before attaching any node.
    // The server's fixed native policy is also enforced at this DOM boundary.
    const template = element.ownerDocument.createElement("template");
    template.innerHTML = html;
    for (const child of template.content.querySelectorAll("*")) {
      if (!template.content.contains(child)) continue;
      const tag = child.localName;
      if (DROP.has(tag)) { child.remove(); continue; }
      if (!TAGS.has(tag)) {
        while (child.firstChild) child.parentNode!.insertBefore(child.firstChild, child);
        child.remove(); continue;
      }
      for (const attribute of Array.from(child.attributes)) child.removeAttribute(attribute.name);
    }
    element.replaceChildren(template.content);
  }, [text, html, publication]);
  return <div ref={node} className={`message-text${typeof html === "string" ? " message-markdown" : ""}`} data-display-index={index}/>;
}
