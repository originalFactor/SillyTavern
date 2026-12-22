import type { getDocument, PDFDocumentLoadingTask } from 'pdfjs-dist';

/** Bounded source PDF text extraction, serialized into the owning browser realm. */
export async function extractSourcePdf(w: {
    __loadSourcePdf(): Promise<{ getDocument: typeof getDocument }>;
    addEventListener: Window['addEventListener'];
    removeEventListener: Window['removeEventListener'];
    setTimeout: Window['setTimeout'];
    clearTimeout: Window['clearTimeout'];
}, blob: Blob): Promise<string> {
    const limit = 4 * 1024 * 1024;
    if (blob.size > limit) throw Error('Invalid PDF: input exceeds 4 MiB');
    let task: PDFDocumentLoadingTask | undefined;
    let reader: ReadableStreamDefaultReader | undefined;
    let stopped = false;
    let rejectStopped: (error: Error) => void;
    const interruption = new Promise<never>((_, reject) => { rejectStopped = reject; });
    // Reading may outlive retirement; no continuation may create a parser afterward.
    const active = () => { if (stopped) throw Error('PDF conversion stopped; owning browser realm retired or deadline exceeded.'); };
    const destroy = () => { if (task) void task.destroy().catch(() => {}); };
    const stop = (message: string) => {
        if (stopped) return;
        stopped = true;
        rejectStopped(Error(message));
        if (reader) void reader.cancel().catch(() => {});
        destroy();
    };
    const retire = () => stop('PDF conversion stopped; owning browser realm retired.');
    w.addEventListener('pagehide', retire, { once: true });
    w.addEventListener('freeze', retire, { once: true });
    const timer = w.setTimeout(() => stop('PDF conversion exceeded its 10-second deadline.'), 10_000);
    // Count before retaining chunks; UTF-8 output is bounded without allocating an encoded copy.
    const byteLength = (text: string) => {
        let size = 0;
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code < 0x80) size++;
            else if (code < 0x800) size += 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { size += 4; i++; }
            else size += 3;
            if (size > limit) break;
        }
        return size;
    };
    const convert = async () => {
        const data = await blob.arrayBuffer();
        active();
        if (data.byteLength > limit) throw Error('Invalid PDF: input exceeds 4 MiB');
        const pdfjs = await w.__loadSourcePdf();
        active();
        task = pdfjs.getDocument({ data, isEvalSupported: false, useWorkerFetch: false, useSystemFonts: true, disableFontFace: true });
        const pdf = await task.promise;
        active();
        if (pdf.numPages > 2048) throw Error('Invalid PDF: document exceeds 2048 pages');
        const pages: string[] = [];
        let total = 0;
        for (let index = 1; index <= pdf.numPages; index++) {
            const page = await pdf.getPage(index);
            active();
            const items: string[] = [];
            reader = page.streamTextContent().getReader();
            let first = true;
            if (index > 1 && ++total > limit) throw Error('Invalid PDF: output exceeds 4 MiB');
            try {
                while (true) {
                    const chunk = await reader.read();
                    active();
                    if (chunk.done) break;
                    for (const item of chunk.value.items) {
                        // Source Array.map(item => item.str).join(' ') retains marked-content separators too.
                        const text = 'str' in item ? item.str : '';
                        total += byteLength(text) + (first ? 0 : 1);
                        if (total > limit) throw Error('Invalid PDF: output exceeds 4 MiB');
                        items.push(text);
                        first = false;
                    }
                }
            } finally {
                await reader.cancel();
                reader.releaseLock();
                reader = undefined;
                page.cleanup();
            }
            pages.push(items.join(' '));
        }
        return pages.join('\n').replace(/\r/g, '').replace(/\t|\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n')
            .split('\n').map(line => line.trim()).filter(Boolean).join('\n').replace(/ {2,}/g, ' ').trim();
    };
    try {
        return await Promise.race([convert(), interruption]);
    } finally {
        w.clearTimeout(timer);
        w.removeEventListener('pagehide', retire);
        w.removeEventListener('freeze', retire);
        // Terminate the per-document PDF.js transport even when loading/parsing failed.
        if (!stopped && task) await task.destroy();
    }
}
