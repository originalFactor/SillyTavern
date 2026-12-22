import fs from 'node:fs';

let source: string | undefined;

/** Built from the shared source-derived macro graph; never fetch executable code. */
export function browserDisplayLibrary(): string {
    return source ??= fs.readFileSync(new URL('./extension-runtime/display-macro-runtime.js', import.meta.url), 'utf8');
}
