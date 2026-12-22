import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { init, parse } from 'es-module-lexer';
import { ApiError, requireSafeId } from './contract.js';
import { serverDirectory } from '../server-directory.js';
import { hasCredentialValues, isCredentialField, publicConfiguration } from './redaction.js';
import { readSettings, writeSettings, type HeadlessSession } from './session.js';
import { packageRestartPending } from './package-management.js';
import { EXTENSION_HOST_MODULES } from './extension-host-contract.js';
import { stockAvatarBrowserLibrary } from './stock-avatar-library.js';
import { fontAwesomeBrowserLibrary } from './fontawesome-library.js';
import { modelIconBrowserLibrary } from './model-icon-library.js';
import { registerStscriptLanguage } from './extension-runtime/stscript-language.js';

const require = createRequire(import.meta.url);
const ORIGIN = 'https://extension.invalid';
const MAX_MANIFEST = 512 * 1024;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'disabledExtensions']);
const hash = (value: any) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isObject = (value: any) => value && typeof value === 'object' && !Array.isArray(value);

let highlightSource: string | undefined;
/** Package the installed highlighter, never plugin code, for an offline browser frame. */
function highlightBrowserLibrary() {
    if (highlightSource !== undefined) return highlightSource;
    const entry = fs.readFileSync(require.resolve('highlight.js'), 'utf8');
    const ids = ['./core', ...new Set(Array.from(entry.matchAll(/require\(['"](\.\/languages\/[\w-]+)['"]\)/g), match => match[1]))];
    const factories = ids.map(id => {
        const filename = require.resolve(`highlight.js/lib/${id.slice(2)}`);
        return `${JSON.stringify(id)}: function(module, exports, require) {\n${fs.readFileSync(filename, 'utf8')}\n}`;
    });
    // All require targets are the fixed package's core/languages. No Node globals,
    // filesystem access, network imports or runtime package installation escape.
    const source = `(function() {
        const factories = {${factories.join(',\n')}, "entry": function(module, exports, require) {\n${entry}\n}};
        const cache = Object.create(null);
        function load(id) {
            if (Object.hasOwn(cache, id)) return cache[id].exports;
            if (!Object.hasOwn(factories, id)) throw Error('Unpackaged Highlight.js module: ' + id);
            const module = { exports: {} }; cache[id] = module;
            factories[id](module, module.exports, load); return module.exports;
        }
        window.hljs = load('entry');
        (${registerStscriptLanguage.toString()})(window.hljs);
    })();`;
    highlightSource = source;
    return source;
}

export function readExtensionManifest(directory: string) {
    return JSON.parse(readRegular(directory, 'manifest.json', MAX_MANIFEST));
}

/** Resolve one installed extension, never an arbitrary settings namespace or directory. */
export function extensionTarget(session: HeadlessSession, id: string) {
    const parts = id.split('/');
    if (parts.length > 2 || parts.length === 2 && !['local', 'global'].includes(parts[0])) throw new ApiError(400, 'validation', 'Invalid extension ID.');
    parts.forEach(part => requireSafeId(part, 'extensionId'));
    const name = parts.at(-1)!;
    const root = parts.length === 1 ? path.join(serverDirectory, 'compat-source/upstream/scripts/extensions')
        : parts[0] === 'local' ? session.directories.extensions : path.join(serverDirectory, 'compat-source/upstream/scripts/extensions/third-party');
    const directory = path.resolve(root, name);
    const manifest = readExtensionManifest(directory);
    // Tavern Helper stores global configuration under this stable field rather
    // than under its repository directory name.
    const inferredNamespace = isTavernHelperManifest(manifest) ? 'tavern_helper' : name;
    const namespace = requireSafeId(manifest.settings_namespace ?? inferredNamespace, 'settings namespace');
    if (RESERVED.has(namespace)) throw new ApiError(400, 'validation', 'Reserved extension settings namespace.');
    return { directory, manifest, namespace, name, isTavernHelper: isTavernHelperManifest(manifest) };
}

function isTavernHelperManifest(manifest: Record<string, unknown>) {
    return typeof manifest.homePage === 'string' && /^https:\/\/github\.com\/n0vi028\/js-slash-runner\/?$/i.test(manifest.homePage);
}

/** No-follow each path component, including the extension root. Never serve directories or symlinks. */
function readRegular(directory: string, relative: string, limit = MAX_FILE) {
    if (!relative || relative.includes('\\') || path.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new ApiError(400, 'validation', 'Invalid extension asset path.');
    let filename = directory;
    const root = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!root?.isDirectory() || root.isSymbolicLink()) throw new ApiError(404, 'not_found', 'Extension not found.');
    for (const part of relative.split('/')) {
        filename = path.join(filename, part);
        const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink()) throw new ApiError(404, 'not_found', 'Extension asset missing or symlinked.');
        if (filename !== path.join(directory, relative) && !stat.isDirectory()) throw new ApiError(400, 'validation', 'Invalid asset directory.');
        if (filename === path.join(directory, relative) && !stat.isFile()) throw new ApiError(413, 'validation', `Extension asset "${relative}" is not a regular file.`);
    }
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new ApiError(413, 'validation', `Extension asset "${relative}" is not a regular file.`);
        const oversized = () => new ApiError(413, 'validation', `Extension asset "${relative}" exceeds ${limit === MAX_MANIFEST ? '512 KiB' : '4 MiB'}.`);
        if (stat.size > limit) throw oversized();
        // Bound the read itself even if a file grows after fstat.
        const buffer = Buffer.alloc(limit + 1);
        let size = 0;
        while (size < buffer.length) {
            const bytes = fs.readSync(fd, buffer, size, buffer.length - size, null);
            if (!bytes) break;
            size += bytes;
        }
        if (size > limit) throw oversized();
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    } finally { fs.closeSync(fd); }
}

export function readExtensionSettings(session: HeadlessSession, id: string, settings = readSettings(session.directories)) {
    const { namespace } = extensionTarget(session, id);
    const value = Object.hasOwn(settings.extension_settings ?? {}, namespace) ? settings.extension_settings[namespace] : {};
    if (Buffer.byteLength(JSON.stringify(value)) > 1_048_576) throw new ApiError(413, 'validation', 'Extension settings exceed 1 MiB.');
    return { extensionId: id, namespace, revision: hash(value), settings: publicConfiguration(value) };
}

export function saveExtensionSettings(session: HeadlessSession, id: string, patch: any, expectedRevision?: string) {
    if (!isObject(patch) || Buffer.byteLength(JSON.stringify(patch)) > 1_048_576) throw new ApiError(400, 'validation', 'Extension settings patch must be an object of at most 1 MiB.');
    const settings = readSettings(session.directories);
    const current = readExtensionSettings(session, id, settings);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new ApiError(409, 'conflict', 'Extension settings changed. Reload before saving.');
    const stored = settings.extension_settings?.[current.namespace] ?? {};
    if (!isObject(stored)) throw new ApiError(422, 'unsupported', 'This extension uses a non-object namespace; use its dedicated management API.');
    for (const [key, value] of Object.entries(patch)) {
        if (RESERVED.has(key) || isCredentialField(key) || hasCredentialValues(value) || hasCredentialValues(stored[key])) throw new ApiError(400, 'validation', 'Credential and reserved fields are not editable through the extension host.');
    }
    const next = { ...stored, ...patch };
    if (Buffer.byteLength(JSON.stringify(next)) > 1_048_576) throw new ApiError(413, 'validation', 'Extension settings exceed 1 MiB.');
    settings.extension_settings ??= {};
    settings.extension_settings[current.namespace] = next;
    writeSettings(session.directories, settings);
    return readExtensionSettings(session, id, settings);
}

/** Protect the inspected 4.12.2 refresh path without modifying installed source files. */
function protectHelperMessageRefresh(source: string, version: unknown): string {
    const start = source.indexOf('async function rH(e,t){');
    const end = source.indexOf('function iH(', start);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf('async function rH(e,t){', start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '0fff87fbe6c90e2376689000f0bcc3505d52899721cb192033602110b42c62ee') {
        throw new ApiError(422, 'unsupported', 'This Helper message-refresh build has not been inspected. The source package has not been changed.');
    }
    const formatting = '_e(n.mes,n.name,n.is_system,n.is_user,e)';
    const avatar = 'n.force_avatar?n.force_avatar:n.is_user?pe(`persona`,We):He===void 0?Be:b[Number(He)].avatar===`none`?D:pe(`avatar`,b[Number(He)].avatar)';
    const protectedBody = original.replace('let n=x[e];', `let n=x[e];const __headlessRendered=${formatting},__headlessAvatar=window.__extensionMessageAvatar(n);`)
        .replace(avatar, '__headlessAvatar')
        .replace(`.empty().append(${formatting})`, '.empty().append(__headlessRendered)');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** A source script strip is a Teleport child, never its own combined destination. */
function protectHelperButtonDestination(source: string, version: unknown): string {
    const marker = 'function j7(e){';
    const start = source.indexOf(marker);
    const end = source.indexOf('function ', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '1b88d1e2efc9e6ea8d67d3c50a8e27bfe1ec0a5ac90522afd2b539731babcf79') {
        throw new ApiError(422, 'unsupported', 'This Helper button-destination build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = original.replace('n.children(`.qr--buttons`)', 'n.children(`.qr--buttons:not([id^="script_container_"])`)');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Redirect only the reviewed Helper namespace writer, never legacy character HTTP. */
function protectHelperCharacterWriter(source: string, version: unknown): string {
    const marker = 'async function Uk(e,t,n,r=!0){';
    const start = source.indexOf(marker);
    const end = source.indexOf('var Wk=', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== 'b753de62a961ef54064c974d2401287ecc1965134e676bd89ec8e9f6c4fa9978') {
        throw new ApiError(422, 'unsupported', 'This Helper character-writer build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = original.replace(marker, marker + 'if(t===`tavern_helper`)return window.SillyTavern.getContext().writeExtensionField(e,t,n,r);');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Keep source Helper preset saves scoped to extensions in both active and named state. */
function protectHelperPresetWriter(source: string, version: unknown): string {
    const marker = 'async function vF(e,t,n){';
    const start = source.indexOf(marker);
    const end = source.indexOf('var yF=', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '4405e3558e8607c9c03fc2e34794b4e0a462f48fbec2a2441bb94380b474df71') {
        throw new ApiError(422, 'unsupported', 'This Helper preset-writer build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = 'async function vF(e,t,n){let r=Ak.getPresetList(),i=_.get(r.preset_names,t,-1);if(i===-1)return;await Ak.writePresetExtensionField({name:t,path:`tavern_helper`,value:n})}';
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Source message-variable writes must not mutate the immutable transcript snapshot. */
function protectHelperMessageVariables(source: string, version: unknown): string {
    const marker = 'function WI(e,t={type:`chat`}){';
    const start = source.indexOf(marker);
    const end = source.indexOf('function ', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '7b625262abbb25dc8bfaa4fdf5c34415dcd60303f3d2a0e228798f864c92252b') {
        throw new ApiError(422, 'unsupported', 'This Helper message-variable writer build has not been inspected. The source package has not been changed.');
    }
    const messageStart = original.indexOf('let n=x.at(t.message_id);');
    const messageEnd = original.indexOf('case`chat`:', messageStart);
    // Keep source index checks and the void return. Async failures use the host's
    // existing unhandledrejection diagnostic boundary; never retry the mutation.
    const protectedBody = original.slice(0, messageStart)
        + 'void window.TavernHelper.setChatMessages([{message_id:t.message_id<0?x.length+t.message_id:t.message_id,data:e}],{refresh:`none`});break}'
        + original.slice(messageEnd);
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Keep detached source playlist drafts off the immutable chat metadata view. */
function protectHelperAudioPlaylist(source: string, version: unknown): string {
    const marker = 'function xF(e){';
    const start = source.indexOf(marker);
    const end = source.indexOf('var SF=', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== 'e6a884fed8242ec57408b2121f36e6ded7c4d6450843653b842120b1994d3bd8') {
        throw new ApiError(422, 'unsupported', 'This Helper audio-playlist writer build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = original.replace('I(u,()=>{l.settings[e]=u.value})', 'I(u,()=>{if(window.__extensionSaveAudioPlaylist){void window.__extensionSaveAudioPlaylist(e,Dk(u.value));return}l.settings[e]=u.value})');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** The reviewed playlist template omits the draggable import used by source script editors. */
function protectHelperAudioPlaylistOrder(source: string, version: unknown): string {
    const marker = 'function Ite(';
    const start = source.indexOf(marker);
    const end = source.indexOf('var Lte=', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== 'f8de76a24b2abb4ffc584c5a9cc766fc65d8b2b293e4f06f41eacbabbde2429c') {
        throw new ApiError(422, 'unsupported', 'This Helper audio-playlist order build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = original.replace('let o=ds(`VueDraggable`)', 'let o=R8')
        .replace('direction:`vertical`,"item-key":`id`', 'direction:`vertical`,"force-fallback":!0,"item-key":`id`');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Source controls observe native receipts; their hidden audio element never dispatches media. */
function protectHelperAudioController(source: string, version: unknown): string {
    const marker = 'a=sf(i,{src:()=>n.value.src})';
    const start = source.indexOf(marker);
    const end = source.indexOf('function u(){sm({component:Lte', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '437c5427307afa11c56266a11556fe932763e7f7e99ed52b2a5a009b66a83777') {
        throw new ApiError(422, 'unsupported', 'This Helper audio-controller build has not been inspected. The source package has not been changed.');
    }
    const controlsEnd = original.indexOf(';{let e=G(');
    const protectedBody = original.slice(0, controlsEnd).replace(marker + ',', '')
        + ';ho(()=>{!n.value.src&&n.value.playlist.length>0&&(n.value.src=n.value.playlist[0].url)});'
        + 'I(()=>n.value,(model,previous,cleanup)=>{cleanup(window.__extensionBindAudioController(r.audioType,model,I,()=>r.enabled))},{immediate:!0,flush:`sync`});';
    for (const token of ['audio_ref:i,controls:a,', 'onEnded:l,', 'onEnded:r.onEnded']) {
        if (source.split(token).length !== 2) throw new ApiError(422, 'unsupported', 'This Helper audio-controller build has not been inspected. The source package has not been changed.');
    }
    return (source.slice(0, start) + protectedBody + source.slice(end)).replace('audio_ref:i,controls:a,', '').replace('onEnded:l,', '').replace('onEnded:r.onEnded', '');
}

/** A scoped save retires its realm: collect a file selection before its first write. */
function protectHelperScriptImport(source: string, version: unknown): string {
    const marker = 'async function l(e,t){t&&await Promise.allSettled(';
    const start = source.indexOf(marker);
    const end = source.indexOf('let u=null;', start + marker.length);
    const original = source.slice(start, end);
    if (version !== '4.12.2' || start < 0 || end < 0 || source.indexOf(marker, start + 1) !== -1
        || crypto.createHash('sha256').update(original).digest('hex') !== '6a630a32fcf85a7feb6c39188f326503b9001fa6b4915ae07fa7c868f90ba74d') {
        throw new ApiError(422, 'unsupported', 'This Helper script-import build has not been inspected. The source package has not been changed.');
    }
    const protectedBody = original.replace('t&&await Promise.allSettled(', 'if(!t)return;const __headlessImports=await Promise.allSettled(')
        .replace(',FI(e).script_trees.push(r)', ';return r')
        .replace('}}))}', '}}));const __headlessTrees=[];for(const r of __headlessImports)if(r.status===`fulfilled`&&r.value!==void 0)__headlessTrees.push(r.value);if(__headlessTrees.length)FI(e).script_trees.push(...__headlessTrees)}');
    return source.slice(0, start) + protectedBody + source.slice(end);
}

/** Cross-library source moves/copies must commit as one native, revision-checked operation. */
function protectHelperScriptTransfer(source: string, version: unknown): string {
    const rootMove = 'handleMove:(e,t)=>{let n=_.remove(r.value.script_trees,t=>t.id===e);FI(t).script_trees.push(...n)}';
    const folderMove = 'handleScriptMove:(e,t)=>{let n=_.remove(o.value.scripts,t=>t.id===e);FI(t).script_trees.push(...n)}';
    const rootCopy = 'handleCopy:(e,t)=>{let n=_.find(r.value.script_trees,t=>t.id===e);if(!n)return;let i=Dk(n);i.id=d(),i.enabled=!1,FI(t).script_trees.push(i)}';
    const folderCopy = 'handleScriptCopy:(e,t)=>{let n=_.find(o.value.scripts,t=>t.id===e);if(!n)return;let r=Dk(n);r.id=d(),r.enabled=!1,FI(t).script_trees.push(r)}';
    if (version !== '4.12.2' || [rootMove, folderMove, rootCopy, folderCopy].some(marker => source.indexOf(marker) < 0 || source.indexOf(marker) !== source.lastIndexOf(marker))
        || crypto.createHash('sha256').update(rootMove).digest('hex') !== '499b192aba14ca4717fa23cdfbe9808c5e9f2b6ec90c5cd22ec8e9b895b7a792'
        || crypto.createHash('sha256').update(folderMove).digest('hex') !== '3ee29fce9ec7feb41633f0389d349eb86b54c7496bfd5940a1d19576854fc498'
        || crypto.createHash('sha256').update(rootCopy).digest('hex') !== '84e318a31f88296a6eab0eab8ebedc2e49fe6f89682b6d5b6d86b6f1ceb6a938'
        || crypto.createHash('sha256').update(folderCopy).digest('hex') !== 'cb5d629ec23ab43779ef0f6bf57008f207d94334f00793c727574ab4ec9f7c53') {
        throw new ApiError(422, 'unsupported', 'This Helper script transfer build has not been inspected. The source package has not been changed.');
    }
    const request = (mode: string, id: string, target: string) => `const result=await window.__extensionRequest("scripts.transfer",{mode:${mode},source:"auto",target:${target},id:${id}});const receipt=result&&result.status==="done"?result.result:result;`;
    return source
        .replace(rootMove, `handleMove:async(e,t)=>{${request('"move"', 'e', 't')}if(!receipt||receipt.requiresReview!==true)throw new Error("Script transfer has no verified receipt.")}`)
        .replace(folderMove, `handleScriptMove:async(e,t)=>{${request('"move"', 'e', 't')}if(!receipt||receipt.requiresReview!==true)throw new Error("Script transfer has no verified receipt.")}`)
        .replace(rootCopy, `handleCopy:async(e,t)=>{${request('"copy"', 'e', 't')}if(!receipt||receipt.requiresReview!==true)throw new Error("Script copy has no verified receipt.")}`)
        .replace(folderCopy, `handleScriptCopy:async(e,t)=>{${request('"copy"', 'e', 't')}if(!receipt||receipt.requiresReview!==true)throw new Error("Script copy has no verified receipt.")}`);
}
 

// Cache only the pure entry transformation. Revisit every dependency and reapply
// all path, package and inventory limits on every read, including cache hits.
let inspectedHelper: { source: string; url: string; imports: ReturnType<typeof parse>[0]; rewritten: string } | undefined;

/** Snapshot manifest-declared assets and local module imports as data, not executable server code. */
export async function readExtensionUi(session: HeadlessSession, id: string) {
    const { directory, manifest, name, namespace } = extensionTarget(session, id);
    if (packageRestartPending(directory)) throw new ApiError(409, 'conflict', 'Restart required before loading changed extension code.');
    await init;
    if (packageRestartPending(directory)) throw new ApiError(409, 'conflict', 'Restart required before loading changed extension code.');
    const base = `${ORIGIN}/scripts/extensions/${id.includes('/') ? 'third-party/' : ''}${encodeURIComponent(name)}/`;
    const modules: Record<string, string> = Object.create(null);
    const templates: Record<string, string> = Object.create(null);
    let total = 0;
    let count = 0;
    const load = (file: string) => {
        if (++count > 128) throw new ApiError(413, 'validation', 'Extension UI exceeds 128 assets.');
        const text = readRegular(directory, file);
        total += Buffer.byteLength(text);
        if (total > MAX_TOTAL) throw new ApiError(413, 'validation', 'Extension UI exceeds 4 MiB.');
        return text;
    };
    const shimPaths = new Set<string>(EXTENSION_HOST_MODULES);
    const visit = (file: string): string => {
        const url = new URL(file, base).href;
        if (Object.hasOwn(modules, url)) return url;
        const source = load(file);
        modules[url] = '';
        const helper = file === 'dist/index.js' && isTavernHelperManifest(manifest);
        const cached = helper && manifest.version === '4.12.2' && inspectedHelper?.url === url && inspectedHelper.source === source ? inspectedHelper : undefined;
        const imports = cached?.imports ?? parse(source)[0];
        let rewritten = cached?.rewritten ?? source;
        for (const item of [...imports].reverse()) {
            if (item.type === 'import-meta') continue; // blob URLs are intentionally not asset URLs
            if (!item.specifier || item.type === 'dynamic' && item.glob || item.phase) throw new ApiError(422, 'unsupported', 'Computed or non-evaluation module imports are unavailable in the isolated extension host.');
            const resolved = new URL(item.specifier, url);
            if (resolved.origin !== ORIGIN || resolved.search || resolved.hash) throw new ApiError(422, 'unsupported', `External module imports are unavailable: ${item.specifier}`);
            if (resolved.href.startsWith(base)) {
                const relative = decodeURIComponent(resolved.href.slice(base.length));
                if (!/\.(?:js|mjs)$/.test(relative)) throw new ApiError(422, 'unsupported', 'Only local JavaScript module imports are supported.');
                visit(relative);
            } else if (!shimPaths.has(resolved.pathname)) {
                if (item.type !== 'dynamic') throw new ApiError(422, 'unsupported', `Unsupported host module: ${item.specifier}`);
                // A conditional import is not a startup dependency. Package a throwing
                // module so its promise rejects only when invoked, without any fetch.
                if (!Object.hasOwn(modules, resolved.href)) {
                    if (++count > 128) throw new ApiError(413, 'validation', 'Extension UI exceeds 128 assets.');
                    modules[resolved.href] = `throw new Error(${JSON.stringify(`Unsupported extension host module: ${resolved.pathname}`)});`;
                }
            }
            if (cached) continue;
            // Static imports/reexports exclude the quotes from their offsets;
            // dynamic imports include the entire literal (also for backticks).
            // Replace exactly one literal, including its original delimiters.
            const start = item.type === 'dynamic' ? item.start : item.start - 1;
            const end = item.type === 'dynamic' ? item.end : item.end + 1;
            rewritten = rewritten.slice(0, start) + JSON.stringify(resolved.href) + rewritten.slice(end);
        }
        if (helper && !cached) {
            rewritten = protectHelperMessageRefresh(rewritten, manifest.version);
            rewritten = protectHelperButtonDestination(rewritten, manifest.version);
            rewritten = protectHelperCharacterWriter(rewritten, manifest.version);
            rewritten = protectHelperPresetWriter(rewritten, manifest.version);
            rewritten = protectHelperMessageVariables(rewritten, manifest.version);
            rewritten = protectHelperScriptImport(rewritten, manifest.version);
            rewritten = protectHelperScriptTransfer(rewritten, manifest.version);
            rewritten = protectHelperAudioPlaylist(rewritten, manifest.version);
            rewritten = protectHelperAudioPlaylistOrder(rewritten, manifest.version);
            rewritten = protectHelperAudioController(rewritten, manifest.version);
            if (imports.length <= 1024) inspectedHelper = { source, url, imports, rewritten };
        }
        modules[url] = rewritten;
        return url;
    };
    const entries: string[] = [];
    const scripts = manifest.js === undefined ? [] : Array.isArray(manifest.js) ? manifest.js : [manifest.js];
    for (const file of scripts) {
        if (typeof file !== 'string') throw new ApiError(400, 'validation', 'Invalid manifest js entry.');
        entries.push(visit(file));
    }
    if (manifest.entry && !entries.length && manifest.runtime !== 'headless' && manifest.runtime !== 'server-plugin') entries.push(visit(String(manifest.entry)));
    const cssFiles = manifest.css === undefined ? [] : Array.isArray(manifest.css) ? manifest.css : [manifest.css];
    const css = cssFiles.map((file: any) => { if (typeof file !== 'string') throw new ApiError(400, 'validation', 'Invalid manifest css entry.'); return load(file); });
    // HTML templates are data. Bounded discovery supports renderExtensionTemplateAsync with dynamic template names.
    let inspected = 0;
    const scan = (relative = '', depth = 0) => {
        const entries = fs.readdirSync(path.join(directory, relative), { withFileTypes: true });
        if (entries.length > 512) throw new ApiError(413, 'validation', 'Extension directory is too large.');
        for (const entry of entries) {
            if (++inspected > 2048) throw new ApiError(413, 'validation', 'Extension template inventory exceeds 2048 entries.');
            const file = relative ? `${relative}/${entry.name}` : entry.name;
            // Stop discovery at its depth bound. Extensions may ship unrelated
            // source trees below it; their presence must not reject usable UI.
            if (entry.isDirectory() && depth < 4 && !['node_modules', '.git'].includes(entry.name)) scan(file, depth + 1);
            else if (entry.isFile() && entry.name.endsWith('.html')) templates[file] = load(file);
        }
    };
    scan();
    const ui = typeof manifest.ui === 'string' ? manifest.ui : null;
    const html = ui ? templates[ui] ?? load(ui) : '';
    if (!entries.length && !html) throw new ApiError(422, 'unsupported', 'No browser settings UI is declared by this extension.');
    const { libraries, frameLibraries } = hostLibraries ??= loadHostLibraries();
    return { extensionId: id, name, namespace, version: typeof manifest.version === 'string' ? manifest.version : '0.0.0', isTavernHelper: isTavernHelperManifest(manifest), base, entries, modules, templates, css, html, libraries: { ...libraries }, frameLibraries: { ...frameLibraries }, activate: typeof manifest.activate === 'string' ? manifest.activate : null };
}

// Like the bundled highlighter and fonts, host dependencies are part of the
// running server build. Never retain extension assets or per-user state here.
let hostLibraries: ReturnType<typeof loadHostLibraries> | undefined;
function loadHostLibraries() {
    const libraries = {
        jquery: fs.readFileSync(require.resolve('jquery/dist/jquery.min.js'), 'utf8'),
        handlebars: fs.readFileSync(require.resolve('handlebars/dist/handlebars.min.js'), 'utf8'),
        purify: fs.readFileSync(require.resolve('dompurify/dist/purify.min.js'), 'utf8'),
        readability: '(() => { const module = { exports: {} };\n'
            + fs.readFileSync(require.resolve('@mozilla/readability/Readability.js'), 'utf8')
            + '\n;window.Readability = module.exports;\n'
            + fs.readFileSync(require.resolve('@mozilla/readability/Readability-readerable.js'), 'utf8')
            + '\n;window.isProbablyReaderable = module.exports; })();',
        fflate: fs.readFileSync(path.join(path.dirname(require.resolve('fflate/package.json')), 'umd/index.js'), 'utf8'),
        pdfjs: `(() => {
            const source = ${JSON.stringify(fs.readFileSync(require.resolve('pdfjs-dist/build/pdf.min.mjs'), 'utf8'))};
            const workerSource = ${JSON.stringify(fs.readFileSync(require.resolve('pdfjs-dist/build/pdf.worker.min.mjs'), 'utf8'))};
            let loading, retired = false, workerUrl;
            const retire = () => { retired = true; if (workerUrl) URL.revokeObjectURL(workerUrl); };
            window.addEventListener('pagehide', retire, { once: true });
            window.addEventListener('freeze', retire, { once: true });
            window.__loadSourcePdf = () => {
                if (retired) return Promise.reject(Error('PDF converter belongs to a retired browser realm.'));
                return loading ??= (async () => {
                    const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
                    try {
                        const pdfjs = await import(moduleUrl);
                        if (retired) throw Error('PDF converter belongs to a retired browser realm.');
                        workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
                        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
                        return pdfjs;
                    } finally { URL.revokeObjectURL(moduleUrl); }
                })();
            };
        })();`,
        lodash: fs.readFileSync(require.resolve('lodash/lodash.min.js'), 'utf8'),
        fuse: '(() => { const module = { exports: {} };\n' + fs.readFileSync(require.resolve('fuse.js/min'), 'utf8') + '\n;window.Fuse = module.exports; })();',
        moment: fs.readFileSync(require.resolve('moment/min/moment-with-locales.min.js'), 'utf8'),
        bowser: fs.readFileSync(require.resolve('bowser/es5.js'), 'utf8'),
        morphdom: fs.readFileSync(require.resolve('morphdom/dist/morphdom-umd.js'), 'utf8'),
        popper: fs.readFileSync(require.resolve('@popperjs/core/dist/umd/popper.min.js'), 'utf8'),
        showdown: fs.readFileSync(require.resolve('showdown/dist/showdown.min.js'), 'utf8'),
        cropper: fs.readFileSync(require.resolve('cropperjs/dist/cropper.min.js'), 'utf8')
            + '\n;' + fs.readFileSync(require.resolve('jquery-cropper/dist/jquery-cropper.min.js'), 'utf8')
            + '\n;(() => { const style = document.createElement("style"); style.textContent = '
            + JSON.stringify(fs.readFileSync(require.resolve('cropperjs/dist/cropper.min.css'), 'utf8')) + '; document.head.append(style); })();',
        toastr: fs.readFileSync(require.resolve('toastr/build/toastr.min.js'), 'utf8')
            + '\n;(() => { const style = document.createElement("style"); style.textContent = '
            + JSON.stringify(fs.readFileSync(require.resolve('toastr/build/toastr.min.css'), 'utf8')) + '; document.head.append(style); })();',
        hljs: highlightBrowserLibrary(),
        avatars: stockAvatarBrowserLibrary(),
        fontawesome: fontAwesomeBrowserLibrary(),
        modelIcons: modelIconBrowserLibrary(),
    };
    // These URLs identify bundled resources; no CDN request is performed.
    const frameLibraries = {
        'https://testingcf.jsdelivr.net/npm/vue/dist/vue.runtime.global.prod.min.js': fs.readFileSync(require.resolve('vue/dist/vue.runtime.global.prod.js'), 'utf8'),
        'https://testingcf.jsdelivr.net/npm/vue-router/dist/vue-router.global.prod.min.js': fs.readFileSync(path.join(path.dirname(require.resolve('vue-router/package.json')), 'dist/vue-router.global.prod.js'), 'utf8'),
        'https://testingcf.jsdelivr.net/gh/N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js': `(() => {
            const name = getIframeName(); _th_impl._init(name);
            for (const level of ['log','debug','info','warn','error']) {
                const original = console[level];
                console[level] = (...args) => { _th_impl._log(name, level, ...args); original(...args); };
            }
            $(window).on('pagehide', () => _th_impl._clearLog(name));
        })();`,
    };
    return { libraries, frameLibraries };
}
