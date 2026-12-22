const NativeURL = URL;

const URL_COUNT = 128;
const URL_BYTES = 16 * 1024 * 1024;

interface ScriptBlobUrl {
    blob: Blob;
    assertActive(): void;
    release(): void;
}

/** Object URLs are shared only within one account's native runtime. */
export class NativeScriptUrls {
    private readonly entries = new Map<string, ScriptBlobUrl>();

    bind(assertActive: () => void): { URL: typeof URL; dispose: () => void } {
        const registry = this;
        const owned = new Set<string>();
        let bytes = 0;
        let disposed = false;
        const check = () => {
            if (disposed) throw Error('The native script object URL owner is disposed.');
            assertActive();
        };
        const ScriptURL = class URL extends NativeURL {
            static createObjectURL(blob: Blob): string {
                check();
                if (!(blob instanceof Blob)) throw new TypeError('Object URLs require a Blob.');
                if (owned.size >= URL_COUNT || bytes + blob.size > URL_BYTES) throw Error('Native script object URLs exceed 128 live URLs or 16 MiB.');
                const url = NativeURL.createObjectURL(blob);
                owned.add(url);
                bytes += blob.size;
                registry.entries.set(url, { blob, assertActive: check, release: () => { owned.delete(url); bytes -= blob.size; } });
                return url;
            }

            static revokeObjectURL(url: string): void {
                check();
                registry.revoke(String(url));
            }
        };
        return {
            URL: ScriptURL,
            dispose: () => {
                if (disposed) return;
                disposed = true;
                for (const url of owned) registry.revoke(url);
            },
        };
    }

    read(url: string): Blob | undefined {
        // Fragments identify separate modules but not separate Blob resources.
        const parsed = new NativeURL(url);
        parsed.hash = '';
        const entry = this.entries.get(parsed.href);
        entry?.assertActive();
        return entry?.blob;
    }

    private revoke(url: string): void {
        const parsed = NativeURL.canParse(url) ? new NativeURL(url) : undefined;
        if (!parsed || parsed.protocol !== 'blob:') return;
        parsed.hash = '';
        const entry = this.entries.get(parsed.href);
        if (!entry) return;
        this.entries.delete(parsed.href);
        entry.release();
        NativeURL.revokeObjectURL(parsed.href);
    }
}
