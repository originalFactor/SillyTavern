// @ts-ignore -- Showdown ships no TypeScript declarations.
import showdown from 'showdown';
import hljs from 'highlight.js/lib/common';
import { parseHTML } from 'linkedom';

type ShowdownModule = {
    Converter: new (options: Record<string, unknown>) => { makeHtml(markdown: string): string };
};

/** Fixed native policy, not the browser's settings, formatter hooks or DOM lifecycle. */
export const NATIVE_MARKDOWN_POLICY = Object.freeze({
    name: 'native-safe-showdown-v1',
    sourceEquivalent: false,
    showdownOptions: Object.freeze({
        ghCodeBlocks: true,
        ghCompatibleHeaderId: true,
        literalMidWordUnderscores: true,
        openLinksInNewWindow: false,
        parseImgDimensions: false,
        strikethrough: true,
        tables: true,
        tasklists: true,
    }),
    sanitizer: 'Native fixed HTML tag allowlist; active/embed subtrees are removed and only recognized code-language classes survive',
});

const showdownModule: ShowdownModule = showdown;
const markdownConverter = new showdownModule.Converter(NATIVE_MARKDOWN_POLICY.showdownOptions);
const MARKDOWN_TAGS: Record<string, true> = {
    a: true, b: true, blockquote: true, br: true, code: true, del: true,
    div: true, em: true, h1: true, h2: true, h3: true, h4: true, h5: true,
    h6: true, hr: true, i: true, li: true, ol: true, p: true, pre: true,
    s: true, span: true, strong: true, sub: true, sup: true, table: true,
    tbody: true, td: true, th: true, thead: true, tr: true, ul: true,
};
const DROP_MARKDOWN_SUBTREE: Record<string, true> = {
    audio: true, base: true, embed: true, form: true, iframe: true,
    img: true, input: true, link: true, math: true, meta: true, object: true,
    script: true, source: true, style: true, svg: true, template: true, video: true,
};
interface MarkdownNode {
    nodeType: number;
    nodeName: string;
    textContent: string | null;
    childNodes: ArrayLike<MarkdownNode>;
    getAttribute?(name: string): string | null;
}

function serializeMarkdownNode(node: MarkdownNode, allowHighlightClasses = false): string {
    if (node.nodeType === 3) return (node.textContent ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (node.nodeType !== 1) return '';
    const tag = node.nodeName.toLowerCase();
    if (Object.hasOwn(DROP_MARKDOWN_SUBTREE, tag)) return '';
    const content = Array.from(node.childNodes, child => serializeMarkdownNode(child, allowHighlightClasses)).join('');
    if (!Object.hasOwn(MARKDOWN_TAGS, tag)) return content;
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    let highlightClass = '';
    if (tag === 'code' || (allowHighlightClasses && tag === 'span')) {
        const classes = (node.getAttribute?.('class') ?? '').split(/\s+/);
        const safeClasses = classes.filter(className => {
            if (tag === 'span') return /^hljs-[a-z0-9_-]+$/i.test(className);
            if (allowHighlightClasses && className === 'hljs') return true;
            const match = /^language-([a-z0-9_+#.-]{1,32})$/i.exec(className);
            return Boolean(match && hljs.getLanguage(match[1].toLowerCase()));
        });
        if (safeClasses.length) highlightClass = ` class="${safeClasses.join(' ')}"`;
    }
    return `<${tag}${highlightClass}>${content}</${tag}>`;
}

/** Sanitize raw HTML using the same deliberately narrow native tag-only policy. */
export function sanitizeNativeHtml(html: string): string {
    if (typeof html !== 'string') throw new TypeError('HTML input must be a string.');
    if (!html) return '';
    const { document } = parseHTML('<!doctype html><html><body></body></html>');
    document.body.innerHTML = html;
    return Array.from(document.body.childNodes, node => serializeMarkdownNode(node)).join('');
}

/** Highlight bounded display code blocks, retaining only highlight.js-owned classes. */
export function highlightNativeCodeBlocks(html: string): string {
    if (typeof html !== 'string') throw new TypeError('HTML input must be a string.');
    if (!html) return '';
    const { document } = parseHTML('<!doctype html><html><body></body></html>');
    document.body.innerHTML = sanitizeNativeHtml(html);
    for (const code of Array.from(document.querySelectorAll('pre code'))) {
        const source = code.textContent ?? '';
        if (!source || source.length > 65536 || ['html>', '<head>', '<body'].some(marker => source.includes(marker))) continue;
        const languageClass = (code.getAttribute('class') ?? '').split(/\s+/).find(className => /^language-[a-z0-9_+#.-]{1,32}$/i.test(className));
        const language = languageClass?.slice('language-'.length).toLowerCase();
        const highlighted = language && hljs.getLanguage(language) ? hljs.highlight(source, { language }) : hljs.highlightAuto(source);
        code.innerHTML = highlighted.value;
        code.setAttribute('class', language && hljs.getLanguage(language) ? `hljs ${languageClass}` : 'hljs');
    }
    return Array.from(document.body.childNodes, node => serializeMarkdownNode(node, true)).join('');
}

/** Pure rendering: no resource loading, settings mutation or transcript publication. */
export function renderNativeMarkdown(markdown: string): string {
    if (typeof markdown !== 'string') throw new TypeError('Markdown input must be a string.');
    if (!markdown) return '';
    return sanitizeNativeHtml(markdownConverter.makeHtml(markdown));
}
