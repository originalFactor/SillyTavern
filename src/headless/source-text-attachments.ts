import { ApiError } from './contract.js';
export type SourceTextAttachmentWindow = {
    document: Document;
    crypto: Pick<Crypto, 'getRandomValues'>;
    TextDecoder: typeof TextDecoder;
    TextEncoder: typeof TextEncoder;
    btoa(value: string): string;
};

export type SourceTextAttachment = { url: string; size: number; name: string; created: number };
export type SourceMediaAttachment = { url: string; type: string; title: string; source: 'upload' };
export type SourceMediaAttachmentUpload = {
    upload: (data: string, subFolder: string, fileName: string, format: string) => Promise<string>;
    subFolder: string;
    attachments: SourceMediaAttachment[];
};

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

/** Uploads bounded UTF-8 text files once through the native account-file bridge. */
export async function uploadSourceTextAttachments(
    w: SourceTextAttachmentWindow,
    files: FileList | null | undefined,
    getStringHash: (value: string) => string | number,
    uploadFileAttachment: (name: string, data: string) => Promise<string | undefined>,
    signal?: AbortSignal,
    convertHtml?: (text: string) => Promise<string>,
    media?: SourceMediaAttachmentUpload,
    dataBank = false,
    findConverter?: (type: string) => ((file: File) => string | Promise<string>) | undefined,
    resetComposer = !dataBank,
): Promise<SourceTextAttachment[]> {
    if (!files?.length) return [];
    const limit = 4 * 1024 * 1024;
    const attachments: SourceTextAttachment[] = [];
    let totalBytes = 0;
    let totalUploadedBytes = 0;
    let totalMediaBytes = 0;
    const assertActive = () => { if (signal?.aborted) throw Error('Source attachment upload was cancelled; inspect uploaded files and do not replay.'); };
    try {
        if (files.length > 100) throw Error('Source text attachments may not exceed 100 files per send.');
        // Ordinary generation has no media handoff. Check the whole selection
        // before uploading even the first text file or invoking converters.
        if (!media && !dataBank) {
            for (let i = 0; i < files.length; i++) {
                if (/^(image|audio|video)\//.test(files[i]?.type ?? '')) throw Error('Use /send for media. Source Generate only supports UTF-8 text attachments.');
            }
        }
        for (let index = 0; index < files.length; index++) {
            const file = files[index];
            assertActive();
            // Data Bank names are labels (including localized dates), never storage paths.
            if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 255 || /[\\\u0000-\u001f\u007f-\u009f]/.test(file.name) || !dataBank && file.name.includes('/')
                || !Number.isSafeInteger(file.size) || file.size < 0) throw Error('A source attachment has invalid file metadata.');
            const extension = file.name.includes('.') ? file.name.split('.').at(-1)!.toLowerCase() : '';
            const mediaType = /^(image|audio|video)\//.exec(file.type)?.[1];
            if (media && mediaType) {
                if (file.size > limit || totalMediaBytes + file.size > limit) throw Error('Source media attachments may not exceed 4 MiB per operation.');
                const buffer = await file.arrayBuffer();
                assertActive();
                if (buffer.byteLength !== file.size) throw Error(`Source attachment “${file.name}” changed while being read.`);
                const bytes = new Uint8Array(buffer);
                let binary = '';
                for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
                const nonce = w.crypto.getRandomValues(new Uint32Array(4));
                const prefix = `${Date.now()}_${getStringHash(file.name)}_${Array.from(nonce, value => value.toString(16).padStart(8, '0')).join('')}`;
                const url = await media.upload(w.btoa(binary), media.subFolder, prefix, extension);
                assertActive();
                if (typeof url !== 'string' || !/^\/?user\/images\//.test(url)) throw Error('Invalid source media receipt. Inspect uploaded media; do not replay.');
                media.attachments.push({ url, type: mediaType, title: file.name, source: 'upload' });
                totalMediaBytes += file.size;
                continue;
            }
            const converter = findConverter?.(file.type);
            if (!converter && /^application\/(?:pdf|epub\+zip|vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.)/.test(file.type)) throw Error(`Source attachments cannot convert “${file.name}” (${file.type}); upload converted UTF-8 text instead.`);
            if (!converter && !file.type.startsWith('text/') && !/^(txt|md|markdown|csv|tsv|jsonl?|xml|ya?ml|toml|ini|log|html?|css|[mc]?js|ts|tsx|jsx|sql|py|sh|rs|go|java|kt|c|h|cpp|hpp|diff|patch)$/.test(extension)) throw Error(`Source Generate only supports UTF-8 text attachments; “${file.name}” is not a text file.`);
            if (file.size > limit || totalBytes + file.size > limit) throw Error('Source text attachments may not exceed 4 MiB per send.');
            const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u;
            let bytes: Uint8Array;
            if (converter) {
                // A converter receives the original File. Never fall back to uploading its binary input.
                const converted = await converter(file);
                assertActive();
                if (typeof converted !== 'string' || invalidText.test(converted)) throw Error('Source file converter must return valid UTF-8 text.');
                if (converted.length > limit - totalUploadedBytes) throw Error('Converted source text attachments may not exceed 4 MiB per send.');
                bytes = new w.TextEncoder().encode(converted);
            } else {
                const buffer = await file.arrayBuffer();
                assertActive();
                if (buffer.byteLength !== file.size) throw Error(`Source attachment “${file.name}” changed while being read.`);
                const text = new w.TextDecoder('utf-8', { fatal: true }).decode(buffer);
                if (invalidText.test(text)) throw Error(`Source attachment “${file.name}” must be UTF-8 text, not binary data.`);
                if (file.type === 'text/html') {
                    if (!convertHtml) throw Error('Source HTML attachments require the bundled sanitizer and Readability converter.');
                    const converted = await convertHtml(text);
                    assertActive();
                    if (typeof converted !== 'string') throw Error('Source HTML conversion did not return text.');
                    bytes = new w.TextEncoder().encode(converted);
                } else {
                    // Source extractTextFromMarkdown uses postProcessText(text, false), selected by MIME only.
                    bytes = file.type === 'text/markdown'
                        ? new w.TextEncoder().encode(text.replace(/\r/g, '').replace(/\t/g, ' ').replace(/\u00A0/g, ' ')
                            .replace(/\n{4,}/g, '\n\n\n\n').split('\n').map(line => /^\s+$/.test(line) ? '' : line).join('\n')
                            .replace(/ {2,}/g, ' ').trim())
                        : new Uint8Array(buffer);
                }
            }
            if (bytes.length > limit || totalUploadedBytes + bytes.length > limit) throw Error('Converted source text attachments may not exceed 4 MiB per send.');
            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
            const base64 = w.btoa(binary);
            const nonce = dataBank ? undefined : w.crypto.getRandomValues(new Uint32Array(4));
            const prefix = `${Date.now()}_${getStringHash(file.name)}${nonce ? `_${Array.from(nonce, value => value.toString(16).padStart(8, '0')).join('')}` : ''}`;
            const url = await uploadFileAttachment(`${prefix}.txt`, base64);
            assertActive();
            if (typeof url !== 'string' || !url) throw Error(`Could not upload source attachment “${file.name}”. The generation was not sent; do not retry this upload automatically.`);
            attachments.push({ url, size: dataBank ? Math.round(base64.length * 0.75) : file.size, name: file.name, created: Date.now() });
            totalBytes += file.size;
            totalUploadedBytes += bytes.length;
        }
        return attachments;
    } finally {
        if (resetComposer) {
            const form = w.document.getElementById('file_form') as HTMLFormElement | null;
            form?.reset?.();
        }
    }
}
export function sourceAttachmentFiles(value: unknown): SourceTextAttachment[] {
    if (!Array.isArray(value) || value.length > 100) throw new ApiError(400, 'validation', 'Source attachment receipt is invalid.');
    let totalBytes = 0;
    return value.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ApiError(400, 'validation', 'Source attachment receipt is invalid.');
        const file = item as Record<string, unknown>;
        if (typeof file.url !== 'string' || !/^\/?users?\/files\/[A-Za-z0-9_.%~-]+$/.test(file.url)
            || typeof file.name !== 'string' || !file.name || file.name.length > 255 || /[\/\\\u0000-\u001f\u007f-\u009f]/.test(file.name)
            || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES
            || typeof file.created !== 'number' || !Number.isSafeInteger(file.created) || file.created < 0) throw new ApiError(400, 'validation', 'Source attachment receipt is invalid.');
        totalBytes += file.size;
        if (totalBytes > MAX_TOTAL_BYTES) throw new ApiError(413, 'validation', 'Source attachment receipt exceeds its 4 MiB bound.');
        return { url: file.url, name: file.name, size: file.size, created: file.created };
    });
}

