import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createJimp } from '@jimp/core';
import bmp from '@jimp/js-bmp';
import gif from '@jimp/js-gif';
import tiff from '@jimp/js-tiff';
import { methods as resize } from '@jimp/plugin-resize';

type Raster = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
type Codec = {
    init(module: WebAssembly.Module): Promise<unknown>;
    default(input: unknown, options?: Record<string, unknown>): Promise<ArrayBuffer | Raster>;
};
type CodecName = 'png' | 'jpeg' | 'webp';
const require = createRequire(import.meta.url);
const codecs = new Map<string, Promise<Codec>>();

function loadCodec(name: CodecName, direction: 'encode' | 'decode'): Promise<Codec> {
    const key = `${name}/${direction}`;
    let loaded = codecs.get(key);
    if (!loaded) {
        loaded = (async () => {
            // Resolve from the declared Jimp dependency, including its packaged pnpm dependency graph.
            // Dynamic imports select the dependency's own module instance; no global fetch patch is needed.
            const dependency = createRequire(require.resolve(`@jimp/wasm-${name}/package.json`));
            const entry = dependency.resolve(`@jsquash/${name}/${direction}.js`);
            const directory = path.dirname(entry);
            const codec: Codec = await import(pathToFileURL(entry).href);
            let binary: string;
            if (name === 'png') binary = 'codec/pkg/squoosh_png_bg.wasm';
            else if (name === 'jpeg') binary = `codec/${direction === 'encode' ? 'enc/mozjpeg_enc' : 'dec/mozjpeg_dec'}.wasm`;
            else if (direction === 'decode') binary = 'codec/dec/webp_dec.wasm';
            else {
                const featureDependency = createRequire(entry);
                const { simd } = featureDependency('wasm-feature-detect') as { simd(): Promise<boolean> };
                binary = `codec/enc/webp_enc${await simd() ? '_simd' : ''}.wasm`;
            }
            const module = await WebAssembly.compile(await fs.readFile(path.join(directory, binary)));
            await codec.init(module);
            return codec;
        })();
        codecs.set(key, loaded);
    }
    return loaded;
}

function format<Mime extends `image/${CodecName}`>(mime: Mime) {
    const name = mime.slice(6) as CodecName;
    return () => ({
        mime,
        hasAlpha: mime !== 'image/jpeg',
        async decode(bytes: Buffer) {
            const codec = await loadCodec(name, 'decode');
            const image = await codec.default(bytes) as Raster;
            return { ...image, data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength) };
        },
        async encode(bitmap: Raster, options: { quality?: number } = {}) {
            const codec = await loadCodec(name, 'encode');
            const result = await codec.default(bitmap, options) as ArrayBuffer;
            return Buffer.from(result);
        },
    });
}

/** Source media uses explicit local WASM initialization; browser-oriented Jimp adapters fetch file URLs in Node. */
export const SourceImageJimp = createJimp({
    formats: [format('image/png'), format('image/jpeg'), format('image/webp'), bmp, gif, tiff],
    plugins: [resize],
});
