import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import hljs from 'highlight.js';
import Fuse from 'fuse.js';
import { JSDOM } from 'jsdom';
import { File } from 'node:buffer';
import { installExtensionRuntime } from '../dist/src/headless/extension-runtime/core.js';
import { init, parse } from 'es-module-lexer';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { readExtensionUi, readExtensionSettings, saveExtensionSettings } from '../dist/src/headless/extension-ui.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, directory, session;
function install(manifest = {}, source = '') {
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ js: 'index.js', ...manifest }));
    fs.writeFileSync(path.join(directory, 'index.js'), source);
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-ui-'));
    directory = path.join(root, 'extensions', 'demo'); fs.mkdirSync(directory, { recursive: true });
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directoryPath of Object.values(directories)) fs.mkdirSync(directoryPath, { recursive: true });
    session = { directories };
    fs.writeFileSync(path.join(directories.root, 'settings.json'), JSON.stringify({ extension_settings: { demo: { enabled: false, nested: { keep: true }, api_key: 'hidden-value' } }, oai_settings: { model: 'keep-provider' } }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('bounded extension UI snapshots', () => {
    test('returns exact offline stock PNG bytes without filesystem or network capabilities', async () => {
        install();
        const bundle = await readExtensionUi(session, 'local/demo');
        const sandbox = { window: {} };
        for (const name of ['require', 'process', 'module', 'fetch', 'XMLHttpRequest', 'WebSocket', 'Image']) {
            Object.defineProperty(sandbox, name, { get() { throw new Error(`Unavailable browser capability: ${name}`); } });
        }
        const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
        vm.runInContext(bundle.libraries.avatars, context, { timeout: 1000 });
        const avatars = context.window.__extensionStockAvatars;
        const names = ['ai4.png', 'five.png', 'quill.png', 'user-default.png'];
        expect(Object.keys(avatars)).toEqual(names.map(name => `img/${name}`));
        expect(Object.isFrozen(avatars)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(context.window, '__extensionStockAvatars')).toMatchObject({ writable: false, configurable: false });
        for (const name of names) {
            const url = avatars[`img/${name}`];
            expect(url).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
            const bytes = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
            const supplied = fs.readFileSync(path.join(serverDirectory, 'default/content/source-avatars', name));
            expect(bytes.equals(supplied)).toBe(true);
        }
        for (const unknown of ['img/../settings.json', 'file:///etc/passwd', 'https://elsewhere.invalid/avatar.png', 'img/ai4.png?other', '__proto__']) {
            expect(Object.hasOwn(avatars, unknown)).toBe(false);
        }
        const next = await readExtensionUi(session, 'local/demo');
        expect(next.libraries.avatars).toBe(bundle.libraries.avatars);
        const other = vm.createContext({ window: {} });
        vm.runInContext(next.libraries.avatars, other, { timeout: 1000 });
        expect(other.window.__extensionStockAvatars).not.toBe(avatars);
        expect({ ...other.window.__extensionStockAvatars }).toEqual({ ...avatars });
    });
    test('embeds source model artwork without resolving paths or granting network access', async () => {
        install();
        const bundle = await readExtensionUi(session, 'local/demo'), sandbox = { window: {} };
        for (const name of ['require', 'process', 'fetch', 'XMLHttpRequest', 'Image']) Object.defineProperty(sandbox, name, { get() { throw Error(`Unavailable: ${name}`); } });
        vm.runInNewContext(bundle.libraries.modelIcons, sandbox);
        const icons = sandbox.window.__extensionModelIcons;
        expect(Object.isFrozen(icons)).toBe(true);
        for (const name of ['custom', 'openai', 'claude', 'makersuite', 'vertexai', 'novel', 'kobold', 'textgenerationwebui']) {
            const artwork = fs.readFileSync(path.join(serverDirectory, 'default/content/source-model-icons', `${name}.svg`), 'utf8');
            expect(icons[name]).toBe(artwork);
        }
        for (const name of ['../settings', '__proto__', 'https://external.invalid/icon', 'custom?other']) expect(Object.hasOwn(icons, name)).toBe(false);
    });
    test('packages the installed Fuse for offline fuzzy lookup without leaking CommonJS or Node capabilities', async () => {
        install();
        const bundle = await readExtensionUi(session, 'local/demo');
        const sandbox = { window: {} };
        for (const name of ['require', 'process', 'module', 'fetch', 'XMLHttpRequest', 'WebSocket']) {
            Object.defineProperty(sandbox, name, { get() { throw new Error(`Unavailable browser capability: ${name}`); } });
        }
        const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
        vm.runInContext(bundle.libraries.fuse, context, { timeout: 1000 });
        const BrowserFuse = context.window.Fuse;
        expect(BrowserFuse.version).toBe(Fuse.version);
        const members = [{ avatar: 'b.png', name: 'Beatrice', index: 1 }, { avatar: 'missing.png', index: -1 }, { avatar: 'a.png', name: 'Ada Lovelace', index: 0 }];
        for (const query of ['Adaa Lovelace', 'bea', 'missing.png', 'a.png', 'ZZZZZZZZZZZZZZZZZZ']) {
            expect(new BrowserFuse(members, { keys: ['avatar', 'name'] }).search(query)).toEqual(new Fuse(members, { keys: ['avatar', 'name'] }).search(query));
        }
    });
    test('packages the real offline highlighter with every installed language and no Node globals', async () => {
        install();
        const bundle = await readExtensionUi(session, 'local/demo');
        const context = vm.createContext({ window: {} });
        vm.runInContext(bundle.libraries.hljs, context, { timeout: 5000 });
        const browser = context.window.hljs;
        expect(browser.versionString).toBe(hljs.versionString);
        expect(browser.listLanguages()).toEqual([...hljs.listLanguages(), 'stscript']);
        for (const [language, code] of [['javascript', 'const answer = 42;'], ['json', '{"answer":42}'], ['python', 'def answer():\n    return 42'], ['html', '<b>hello</b>'], ['css', 'body { color: red; }'], ['markdown', '# Hello']]) {
            expect(browser.highlight(code, { language }).value).toBe(hljs.highlight(code, { language }).value);
        }
        expect(browser.highlight('<script>alert(1)</script>', { language: 'plaintext' }).value).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(browser.highlightAuto('const answer = 42;', ['javascript', 'json']).language).toBe('javascript');
        const script = browser.highlight('/let count 42 | /pass mode="brief" {{var::count}}', { language: 'stscript' }).value;
        expect(script).toContain('class="hljs-variable">/let ');
        expect(script).toContain('class="hljs-number">42');
        expect(script).toContain('class="hljs-property">mode=');
        expect(script).toContain('class="hljs-string">&quot;brief&quot;');
        expect(script).toContain('class="hljs-variable">{{var::count}}');
        expect(browser.highlight('/pass <script>alert(1)</script>', { language: 'stscript' }).value).not.toContain('<script>');
        expect(context.require).toBeUndefined(); expect(context.process).toBeUndefined(); expect(context.module).toBeUndefined();
    });
    test('keeps registered highlighter languages isolated even when snapshot source is cached', async () => {
        install();
        const first = await readExtensionUi(session, 'local/demo');
        const a = vm.createContext({ window: {} }), b = vm.createContext({ window: {} });
        vm.runInContext(first.libraries.hljs, a, { timeout: 5000 });
        a.window.hljs.registerLanguage('frame-only', () => ({ keywords: 'custom' }));
        first.libraries.jquery = 'changed by caller';
        delete first.frameLibraries['https://testingcf.jsdelivr.net/npm/vue/dist/vue.runtime.global.prod.min.js'];
        const second = await readExtensionUi(session, 'local/demo');
        expect(second.libraries.jquery).toContain('jQuery');
        expect(second.frameLibraries['https://testingcf.jsdelivr.net/npm/vue/dist/vue.runtime.global.prod.min.js']).toContain('Vue');
        expect(second.libraries.hljs).toBe(first.libraries.hljs);
        vm.runInContext(second.libraries.hljs, b, { timeout: 5000 });
        expect(b.window.hljs.getLanguage('frame-only')).toBeUndefined();
        expect(hljs.getLanguage('frame-only')).toBeUndefined();
    });
    test.each(['reviewed', 'changed', 'missing', 'duplicate', 'writer-changed', 'writer-missing', 'writer-duplicate', 'preset-changed', 'preset-missing', 'preset-duplicate', 'variables-changed', 'variables-missing', 'variables-duplicate', 'import-changed', 'import-missing', 'import-duplicate', 'transfer-changed', 'transfer-missing', 'transfer-duplicate', 'audio-changed', 'audio-missing', 'audio-duplicate', 'order-changed', 'order-missing', 'order-duplicate', 'controller-changed', 'controller-missing', 'controller-duplicate'])('keeps the reviewed Helper destination and scoped writers fail-closed for %s compiled source', async variant => {
        // Captured 4.12.2 authorities needed for package inspection; neither the
        // entry nor its undeclared globals execute.
        const destination = 'function j7(e){let t=e.find(`div`).filter(function(){return $(this).attr(`id`)===`qr--bar`});t.length>1&&(t.filter(`.TH--qr--bar`).remove(),t=e.find(`div`).filter(function(){return $(this).attr(`id`)===`qr--bar`}));let n=t.length>0?t.first():$(`<div id="qr--bar" class="TH--qr--bar flex-container flexGap5">`).prependTo(e);if(_.get(mt,`quickReplyV2.isCombined`)){let e=n.children(`.qr--buttons`);return(e.length>0?e.first():$(`<div class="qr--buttons">`).appendTo(n))[0]}return n[0]}';
        const refresh = 'async function rH(e,t){if(t&&t.length===0)return;if(UV){await eH();return}if(t??=$(`#chat > .mes[mesid = "${e}"]`),!t)return;let n=x[e];t.attr({mesid:e,swipeid:n.swipe_id??0,ch_name:n.name,is_user:n.is_user,is_system:!!n.is_system,force_avatar:!!n.force_avatar,type:n.extra?.type??``}),t.find(`.avatar img`).attr(`src`,n.force_avatar?n.force_avatar:n.is_user?pe(`persona`,We):He===void 0?Be:b[Number(He)].avatar===`none`?D:pe(`avatar`,b[Number(He)].avatar)),t.find(`.ch_name .name_text`).text(n.name),t.find(`.mesIDDisplay`).text(`#${e}`),n.extra?.token_count&&t.find(`.tokenCounterDisplay`).text(`${n.extra.token_count}t`),n.swipes&&(t.find(`.swipes-counter`).text(`${n.swipe_id+1}\\u200b/\\u200b${n.swipes.length}`),e===x.length-1&&Ie()),t.find(`.mes_text`).empty().append(_e(n.mes,n.name,n.is_system,n.is_user,e)),t.find(`pre code`).each((e,t)=>{Mk(t),$(t).is(`[data-highlighted="yes"]`)&&$(t).css(`position`,`relative`)}),await k.emit(n.is_user?A.USER_MESSAGE_RENDERED:A.CHARACTER_MESSAGE_RENDERED,e)}';
        const chosen = variant === 'missing' ? '' : variant === 'changed' ? destination.replace('e.first()', 'e.last()') : variant === 'duplicate' ? destination + destination : destination;
        const writer = 'async function Uk(e,t,n,r=!0){let i=b[Number(e)];if(!i||(await Ue(String(e)),i=b[Number(e)],_.isEqual(_.get(i.data.extensions,t),n)))return;if(r||(i=Dk(i)),n===void 0?_.unset(i.data.extensions,t):_.set(i.data.extensions,t,n),i.json_data){let r=JSON.parse(i.json_data);n===void 0?_.unset(r.data.extensions,t):_.set(r.data.extensions,t,n),i.json_data=JSON.stringify(r),Number(e)===Number(He)&&$(`#character_json_data`).val(i.json_data)}let a={ch_name:i.name,avatar_url:i.avatar,character_version:i.data.character_version,creator:i.data.creator,creator_notes:i.data.creator_notes,description:i.data.description,first_mes:i.data.first_mes,alternate_greetings:i.data.alternate_greetings,world:i.data.extensions.world,extensions:JSON.stringify(i.data.extensions),chat:i.chat,create_date:i.create_date,personality:i.data.personality,scenario:i.data.scenario,mes_example:i.data.mes_example,talkativeness:i.data.extensions?.talkativeness,fav:i.data.extensions?.fav,tags:i.data.tags},o=fe();_.unset(o,`Content-Type`);let s=await fetch(`/api/characters/edit`,{method:`POST`,headers:o,body:(0,Ek.serialize)(a),cache:`no-cache`});s.ok||console.error(`Failed to save extension field`,await s.text())}';
        const selectedWriter = variant === 'writer-missing' ? '' : variant === 'writer-changed' ? writer.replace('i.data.tags', 'i.tags') : variant === 'writer-duplicate' ? writer + writer : writer;
        const presetWriter = 'async function vF(e,t,n){let r=Ak.getPresetList(),i=_.get(r.preset_names,t,-1);if(i===-1)return;let a=r.presets[i];_.set(a,`extensions.${ik}`,n),await Ak.savePreset(t,a,{skipUpdate:!0})}';
        const selectedPresetWriter = variant === 'preset-missing' ? '' : variant === 'preset-changed' ? presetWriter.replace('i===-1', 'i===-2') : variant === 'preset-duplicate' ? presetWriter + presetWriter : presetWriter;
        const variableWriter = 'function WI(e,t={type:`chat`}){switch(t.type){case`message`:{if(t.message_id=t.message_id===void 0||t.message_id===`latest`?-1:t.message_id,!_.inRange(t.message_id,-x.length,x.length))throw Error(`提供的消息楼层号 \'${t.message_id}\' 超出了范围 (${-x.length}, ${x.length})`);let n=x.at(t.message_id);_.has(n,`variables`)||_.set(n,`variables`,_.times(n.swipes?.length??1,_.constant({}))),_.isPlainObject(_.get(n,`variables`))&&_.set(n,`variables`,_.range(0,n.swipes?.length??1).map(e=>n.variables[e]??{})),_.set(n,[`variables`,_.get(n,`swipe_id`,0)],e),Nk();break}case`chat`:_.set(S,`variables`,e),gt();break;case`character`:{let t=dF();if(t.avatar===void 0)throw Error(`当前没有打开角色卡，保存角色卡变量失败`);pa(t.settings,`variables`).value=e;break}case`preset`:{let t=bF();pa(t.settings,`variables`).value=e;break}case`global`:_.set(mt.variables,`global`,e),Ae();break;case`script`:{if(!t.script_id)throw Error(`保存变量失败, 未指定 script_id`);let n=LI().get(t.script_id);if(!n)return;n.data=e;break}case`extension`:_.set(mt,t.extension_id,e),Ae()}}';
        const selectedVariableWriter = variant === 'variables-missing' ? '' : variant === 'variables-changed' ? variableWriter.replace('swipe_id`,0', 'swipe_id`,1') : variant === 'variables-duplicate' ? variableWriter + variableWriter : variableWriter;
        const importer = 'async function l(e,t){t&&await Promise.allSettled(Array.from(t).map(async t=>{try{let n=JSON.parse(await t.text()),r=(_.has(n,`buttons`)?fk:QO).parse(n);r.enabled=!1,r.id=d(),ek(r)?(r.scripts.forEach(e=>{e.id=d()}),toastr.success(p`成功导入脚本文件夹 \'${r.name}\'`)):toastr.success(p`成功导入脚本 \'${r.name}\'`),FI(e).script_trees.push(r)}catch(e){let n=e;console.error(n),toastr.error(n.message,p`导入脚本文件 \'${t.name}\' 失败`)}}))}';
        const selectedImporter = variant === 'import-missing' ? '' : variant === 'import-changed' ? importer.replace('r.enabled=!1', 'r.enabled=!0') : variant === 'import-duplicate' ? importer + importer : importer;
        const rootMove = 'handleMove:(e,t)=>{let n=_.remove(r.value.script_trees,t=>t.id===e);FI(t).script_trees.push(...n)}';
        const folderMove = 'handleScriptMove:(e,t)=>{let n=_.remove(o.value.scripts,t=>t.id===e);FI(t).script_trees.push(...n)}';
        const rootCopy = 'handleCopy:(e,t)=>{let n=_.find(r.value.script_trees,t=>t.id===e);if(!n)return;let i=Dk(n);i.id=d(),i.enabled=!1,FI(t).script_trees.push(i)}';
        const folderCopy = 'handleScriptCopy:(e,t)=>{let n=_.find(o.value.scripts,t=>t.id===e);if(!n)return;let r=Dk(n);r.id=d(),r.enabled=!1,FI(t).script_trees.push(r)}';
        const transfer = `function transferFixture(r,o,i,c){return {${rootMove},${folderMove},${rootCopy},${folderCopy}}}`;
        const selectedTransfer = variant === 'transfer-missing' ? transfer.replace(rootMove + ',', '') : variant === 'transfer-changed' ? transfer.replace(rootMove, rootMove.replace('FI(t)', 'FI(x)')) : variant === 'transfer-duplicate' ? transfer + transfer : transfer;
        const audio = 'function xF(e){return sF(`${e}_audio`,()=>{let t=hF(),n=M(``),r=M(!1),i=M(0),{enabled:a,mode:o,muted:s,volume:c}=ua(G({get:()=>t.settings.audio[e],set:n=>{t.settings.audio[e]=n}}).value);Sd(c,e=>{e>0&&s.value?s.value=!1:e===0&&!s.value&&(s.value=!0)},{debounce:100});let l=pF(),u=M(l.settings[e]);return I(()=>l.id,()=>{n.value=``,r.value=!1,i.value=0,u.value=l.settings[e]}),I(u,()=>{l.settings[e]=u.value}),{src:n,playing:r,progress:i,enabled:a,mode:o,muted:s,volume:c,playlist:u}})}';
        const selectedAudio = variant === 'audio-missing' ? '' : variant === 'audio-changed' ? audio.replace('l.settings[e]=u.value', 'l.settings[e]=[]') : variant === 'audio-duplicate' ? audio + audio : audio;
        const order = 'function Ite(e,t,n,r,i,a){let o=ds(`VueDraggable`);return z(),V(r.Popup,{buttons:[{name:e.t`确认`,shouldEmphasize:!0,onClick:r.submit},{name:e.t`取消`}]},{default:F(()=>[H(`div`,Dte,[H(`div`,Ote,[H(`h3`,null,j(e.t`列表编辑`),1),H(`div`,{title:e.t`导入音频链接`,class:`menu_button menu_button_icon`,onClick:r.openImporter},[...t[1]||=[H(`i`,{class:`fa-solid fa-file-import`},null,-1)]],8,kte)]),r.model.length===0?(z(),B(`div`,Ate,j(e.t`暂无音频`),1)):Lc(``,!0),U(o,{modelValue:r.model,"onUpdate:modelValue":t[0]||=e=>r.model=e,handle:`.TH-handle`,class:`flex flex-col`,animation:150,direction:`vertical`,"item-key":`id`},{default:F(()=>[(z(!0),B(R,null,gs(r.model,(e,n)=>(z(),B(`div`,{key:e.url,class:`flex items-center gap-0.5`},[t[4]||=H(`span`,{class:`TH-handle shrink-0 cursor-grab select-none active:cursor-grabbing`},`☰`,-1),H(`div`,jte,[H(`span`,Mte,j(e.title),1)]),H(`div`,Nte,[H(`button`,{class:`menu_button interactable`,onClick:e=>r.editItem(n)},[...t[2]||=[H(`i`,{class:`fa-solid fa-pencil`},null,-1)]],8,Pte),H(`button`,{class:`menu_button interactable bg-(--crimson70a)!`,onClick:e=>r.openDeleteConfirm(n)},[...t[3]||=[H(`i`,{class:`fa-solid fa-trash`},null,-1)]],8,Fte)])]))),128))]),_:1},8,[`modelValue`])])]),_:1},8,[`buttons`])}';
        const selectedOrder = variant === 'order-missing' ? '' : variant === 'order-changed' ? order.replace('animation:150', 'animation:200') : variant === 'order-duplicate' ? order + order : order;
        const controller = 'a=sf(i,{src:()=>n.value.src}),o=G({get:()=>r.enabled&&n.value.enabled&&n.value.playing,set:e=>{n.value.playing=e}}),s=G(()=>({repeat_all:p`重复播放所有曲目`,repeat_one:p`重复播放当前曲目`,shuffle:p`随机播放`,play_one_and_stop:p`播放当前曲目并停止`})[n.value.mode]??``),c=G(()=>({repeat_all:`fa-repeat`,repeat_one:`fa-redo-alt`,shuffle:`fa-random`,play_one_and_stop:`fa-cancel`})[n.value.mode]??``);{let e=G({get:()=>{let e=a.duration.value;return!e||isNaN(e)||e===0?0:a.currentTime.value/e*100},set:e=>{a.currentTime.value=e/100*a.duration.value}}),{progress:t,muted:r,volume:i}=ua(n.value);_d(o,a.playing),_d(t,e),_d(r,a.muted),_d(i,a.volume,{transform:{ltr:e=>e/100,rtl:e=>e*100}})}ho(()=>{!n.value.src&&n.value.playlist.length>0&&(n.value.src=n.value.playlist[0].url)});let l=()=>{switch(a.ended.value=!1,n.value.progress=0,n.value.mode){case`repeat_one`:n.value.playing=!0;break;case`repeat_all`:{let e=(n.value.playlist.findIndex(e=>e.url===n.value.src)+1)%n.value.playlist.length;n.value.src=n.value.playlist[e].url,n.value.playing=!0;break}case`shuffle`:n.value.src=_.sample(n.value.playlist).url,n.value.playing=!0;break;case`play_one_and_stop`:n.value.playing=!1}};';
        const selectedController = variant === 'controller-missing' ? '' : variant === 'controller-changed' ? controller.replace('src:()=>n.value.src', 'src:()=>n.value.other') : variant === 'controller-duplicate' ? controller + controller : controller;
        const source = `${chosen}function nextDestination(){}${refresh}function iH(){}${selectedWriter}var Wk={};${selectedPresetWriter}var yF={};${selectedVariableWriter}function nextVariableWriter(){}${selectedImporter}let u=null;${selectedTransfer}${selectedAudio}var SF={};${selectedOrder}var Lte={};function controllerFixture(){let ${selectedController}function u(){sm({component:Lte})}let d={audio_ref:i,controls:a,onEnded:l,};}function renderAudio(){return {onEnded:r.onEnded};}`;
        install({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', version: '4.12.2', js: 'dist/index.js' });
        fs.mkdirSync(path.join(directory, 'dist')); const file = path.join(directory, 'dist/index.js'); fs.writeFileSync(file, source);
        if (variant !== 'reviewed') await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422, code: 'unsupported', message: expect.stringContaining(`${variant.startsWith('controller-') ? 'audio-controller' : variant.startsWith('order-') ? 'audio-playlist order' : variant.startsWith('audio-') ? 'audio-playlist writer' : variant.startsWith('transfer-') ? 'script transfer' : variant.startsWith('import-') ? 'script-import' : variant.startsWith('variables-') ? 'message-variable writer' : variant.startsWith('preset-') ? 'preset-writer' : variant.startsWith('writer-') ? 'character-writer' : 'button-destination'} build has not been inspected`) });
        else {
            const bundle = await readExtensionUi(session, 'local/demo');
            const writeExtensionField = jest.fn(async () => undefined);
            const save = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';Uk;', { window: { SillyTavern: { getContext: () => ({ writeExtensionField }) } } });
            await save('0', 'tavern_helper', { scripts: [] }, false);
            expect(writeExtensionField).toHaveBeenCalledWith('0', 'tavern_helper', { scripts: [] }, false);
            const writePresetExtensionField = jest.fn(async () => undefined);
            const savePreset = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';vF;', { Ak: { getPresetList: () => ({ preset_names: { Reviewed: 0 } }), writePresetExtensionField }, _: { get: (object, key, fallback) => object[key] ?? fallback } });
            await savePreset('0', 'Reviewed', { scripts: [], variables: { retained: true } });
            expect(writePresetExtensionField).toHaveBeenCalledWith({ name: 'Reviewed', path: 'tavern_helper', value: { scripts: [], variables: { retained: true } } });
            await savePreset('0', 'Missing', { scripts: [] });
            expect(writePresetExtensionField).toHaveBeenCalledTimes(1);
            const setChatMessages = jest.fn(async () => undefined);
            const messages = Object.freeze([
                Object.freeze({ is_system: false, variables: Object.freeze([Object.freeze({ retained: true })]) }),
                Object.freeze({ is_system: true, swipe_id: 1, variables: Object.freeze([Object.freeze({ unselected: true }), Object.freeze({ retained: true })]) }),
            ]);
            const replaceVariables = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';WI;', {
                window: { TavernHelper: { setChatMessages } }, x: messages,
                _: { inRange: (value, start, end) => value >= start && value < end },
            });
            for (const message_id of [undefined, 'latest', -1, 1, -2, 0]) {
                const variables = { literal: '<b>变量😀</b>', nested: { values: [1, null, false] } };
                expect(replaceVariables(variables, { type: 'message', message_id })).toBeUndefined();
                expect(setChatMessages).toHaveBeenLastCalledWith([
                    { message_id: message_id === -2 || message_id === 0 ? 0 : 1, data: variables },
                ], { refresh: 'none' });
            }
            for (const message_id of [-3, 2]) expect(() => replaceVariables({}, { type: 'message', message_id })).toThrow('超出了范围');
            expect(setChatMessages).toHaveBeenCalledTimes(6);
            expect(messages[1].variables).toEqual([{ unselected: true }, { retained: true }]);
            let release, nextId = 0;
            const slowRead = new Promise(resolve => { release = resolve; });
            const trees = [], publish = jest.fn((...items) => trees.push(...items));
            const report = jest.fn();
            const importScripts = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';l;', {
                FI: () => ({ script_trees: { push: publish } }), QO: { parse: value => value },
                _: { has: (value, key) => Object.hasOwn(value, key) }, d: () => `import-${++nextId}`,
                ek: value => value.type === 'folder', toastr: { success: jest.fn(), error: report },
                console: { error: jest.fn() }, p: (parts, ...values) => String.raw({ raw: parts }, ...values),
            });
            const pending = importScripts('character', [
                { name: 'first.json', text: async () => JSON.stringify({ type: 'script', id: 'old-first', enabled: true }) },
                { name: 'broken.json', text: async () => '{broken' },
                { name: 'folder.json', text: () => slowRead },
            ]);
            await Promise.resolve(); await Promise.resolve();
            expect(publish).not.toHaveBeenCalled();
            release(JSON.stringify({ type: 'folder', id: 'old-folder', enabled: true, scripts: [{ id: 'old-child', enabled: true }] }));
            await pending;
            expect(publish).toHaveBeenCalledTimes(1);
            expect(trees).toEqual([
                { type: 'script', id: 'import-1', enabled: false },
                { type: 'folder', id: 'import-2', enabled: false, scripts: [{ id: 'import-3', enabled: true }] },
            ]);
            const saveAudio = jest.fn(async () => undefined), watches = [];
            const chatSettings = Object.freeze({ bgm: Object.freeze([{ title: 'Original', url: '/original.ogg' }]) });
            const audioStore = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';xF;', {
                window: { __extensionSaveAudioPlaylist: saveAudio },
                sF: (_id, create) => create, hF: () => ({ settings: { audio: { bgm: {} } } }),
                M: value => ({ value }), ua: value => value, G: config => ({ value: config.get() }), Sd() {},
                pF: () => ({ settings: chatSettings }), I: (value, callback) => watches.push({ value, callback }), Dk: structuredClone,
            })('bgm')();
            audioStore.playlist.value = [{ title: 'Edited', url: '/edited.ogg' }];
            watches[1].callback();
            expect(saveAudio).toHaveBeenCalledWith('bgm', [{ title: 'Edited', url: '/edited.ogg' }]);
            expect(chatSettings.bgm).toEqual([{ title: 'Original', url: '/original.ogg' }]);
            expect(report).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('broken.json'));
            const window = new JSDOM('<form id="send_form"><div id="qr--bar"><div id="script_container_first" class="qr--buttons"><button>First</button></div><div id="script_container_second" class="qr--buttons"><button>Second</button></div></div></form>').window;
            try {
                const { default: jquery } = await import('jquery'); const $ = jquery(window);
                const choose = vm.runInNewContext(bundle.modules[bundle.entries[0]] + ';j7;', { $, _: { get: () => true }, mt: {} });
                const target = choose($('#send_form'));
                expect(target.parentElement.id).toBe('qr--bar'); expect(target.id).toBe('');
                expect(target.children).toHaveLength(0);
                expect([...window.document.querySelectorAll('[id^=script_container_]')].map(node => node.parentElement.id)).toEqual(['qr--bar', 'qr--bar']);
            } finally { window.close(); }
        }
        expect(fs.readFileSync(file, 'utf8')).toBe(source);
        if (variant === 'reviewed') {
            const child = path.join(directory, 'dist/child.js');
            const importing = 'import "./child.js";' + source;
            fs.writeFileSync(file, importing);
            fs.writeFileSync(child, 'export default 1');
            const first = await readExtensionUi(session, 'local/demo');
            const childUrl = new URL('./child.js', first.entries[0]).href;
            expect(first.modules[childUrl]).toBe('export default 1');
            fs.writeFileSync(child, 'export default 2');
            const second = await readExtensionUi(session, 'local/demo');
            expect(second.modules[childUrl]).toBe('export default 2');
            expect(second.modules[second.entries[0]]).toContain(JSON.stringify(childUrl));
            fs.writeFileSync(file, importing.replace('e.first()', 'e.other()'));
            await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422, code: 'unsupported' });
        }
    });
    test.each([
        `import { value } from './child.js';`,
        'import { value } from "./child.js";',
        `import './child.js';`,
        'import "./child.js";',
        `export { value } from './child.js';`,
        'export { value as renamed } from "./child.js";',
        `export * from './child.js';`,
        'export * as child from "./child.js";',
        String.raw`import { value } from './chi\u006cd.js';`,
        `export const later = () => import('./child.js');`,
        'export const later = () => import("./child.js");',
        'export const later = () => import(`./child.js`);',
    ])('rewrites exactly one string literal and produces valid module syntax: %s', async source => {
        install({}, source);
        fs.writeFileSync(path.join(directory, 'child.js'), 'export const value = 42;');
        const bundle = await readExtensionUi(session, 'local/demo');
        const rewritten = bundle.modules[bundle.entries[0]];
        // A substring assertion misses quoted URLs and double-quoted syntax
        // errors. Compile without executing, and inspect the decoded specifier.
        expect(() => new vm.SourceTextModule(rewritten)).not.toThrow();
        await init;
        const [imports] = parse(rewritten);
        expect(imports.map(item => item.specifier)).toEqual([bundle.base + 'child.js']);
        expect(bundle.modules[bundle.base + 'child.js']).toBe('export const value = 42;');
    });
    test('preserves import.meta, comments and unrelated strings while rewriting mixed module edges', async () => {
        const untouched = `const text = 'https://unchanged.invalid/'; /* import "./missing.js" */ export const ownUrl = import.meta.url;`;
        install({}, `import { value } from "./child.js"; ${untouched} export * from './child.js'; export const later=()=>import( /* keep */ \`./child.js\` );`);
        fs.writeFileSync(path.join(directory, 'child.js'), 'export const value = 42;');
        const bundle = await readExtensionUi(session, 'local/demo');
        const rewritten = bundle.modules[bundle.entries[0]];
        expect(() => new vm.SourceTextModule(rewritten)).not.toThrow();
        expect(rewritten).toContain(untouched);
        expect(rewritten).toContain('import( /* keep */ ');
        await init;
        const [imports] = parse(rewritten);
        expect(imports.filter(item => item.type !== 'import-meta').map(item => item.specifier)).toEqual(Array(3).fill(bundle.base + 'child.js'));
    });
    test('stops template discovery at depth four without rejecting unrelated deeper source trees', async () => {
        install({}, 'export const loaded = true;');
        fs.mkdirSync(path.join(directory, 'a/b/c/d/e/f'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'a/b/c/d/boundary.html'), '<p>Included</p>');
        fs.writeFileSync(path.join(directory, 'a/b/c/d/e/hidden.html'), '<p>Not discovered</p>');
        fs.writeFileSync(path.join(directory, 'a/b/c/d/e/f/source.js'), 'throw Error("never evaluated")');
        fs.symlinkSync(root, path.join(directory, 'a/b/c/d/outside'));
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.templates).toEqual({ 'a/b/c/d/boundary.html': '<p>Included</p>' });
        expect(Object.keys(bundle.modules)).toHaveLength(1);
    });
    test('retains directory inventory bounds while ignoring deeper template subtrees', async () => {
        install(); fs.mkdirSync(path.join(directory, 'assets'));
        for (let i = 0; i < 513; i++) fs.writeFileSync(path.join(directory, 'assets', `item-${i}.txt`), '');
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 413, message: 'Extension directory is too large.' });
    });
    test('packages the upstream regex engine virtual module without granting native writes', async () => {
        install({}, "import { getRegexedString, regex_placement, RegexProvider } from '../../../extensions/regex/engine.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/extensions/regex/engine.js');
    });
    test('packages upstream preset-manager factory imports without enabling preset writes', async () => {
        install({}, "import { getPresetManager, initPresetManager } from '../../../preset-manager.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/preset-manager.js');
    });
    test('packages OpenAI data models and parsers without exposing legacy backend routes', async () => {
        install({}, "import { ChatCompletion, Message, MessageCollection, getChatCompletionModel, getStreamingReply, oai_settings } from '../../../openai.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/openai.js');
    });
    test('packages legacy macro registry and no-chat message helper at the upstream path', async () => {
        install({}, "import { MacrosParser, getLastMessageId } from '../../../macros.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/macros.js');
    });
    test('packages local module graphs, cycles, templates, CSS and upstream host imports without evaluating code', async () => {
        install({ css: 'style.css', activate: 'init' }, `import { extension_settings } from '../../../extensions.js'; import './child.js'; export async function init(){throw new Error('never executed on server')}; export const later=()=>import('./child.js');`);
        fs.writeFileSync(path.join(directory, 'child.js'), "import './index.js'; export const child=true;");
        fs.writeFileSync(path.join(directory, 'settings.html'), '<label>{{name}}<input></label>');
        fs.writeFileSync(path.join(directory, 'style.css'), 'label{display:block}');
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.entries).toEqual([bundle.base + 'index.js']);
        expect(Object.keys(bundle.modules)).toHaveLength(2);
        for (const source of Object.values(bundle.modules)) expect(() => new vm.SourceTextModule(source)).not.toThrow();
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/extensions.js');
        expect(bundle.modules[bundle.entries[0]]).toContain(`import("${bundle.base}child.js")`);
        expect(bundle.templates['settings.html']).toContain('{{name}}');
        expect(bundle.libraries.purify).toContain('DOMPurify');
        expect(bundle.libraries.jquery).toContain('jQuery');
        expect(bundle.activate).toBe('init');
    });
    test('packaged browser libraries extract readable attachment text without server or network access', async () => {
        install({}, "import { extractTextFromHTML } from '../../../utils.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only', url: 'https://extension.invalid/' });
        try {
            dom.window.eval(bundle.libraries.purify + '\n;\n' + bundle.libraries.readability);
            const runtime = new Function(`return (${installExtensionRuntime.toString()})`)()(dom.window, {
                unsupported: name => { throw Error(name); }, diagnostic: error => { throw error; }, clean: value => value,
            }, {}, 'en');
            const article = 'Actual article content, with enough text for source Readability to select it. '.repeat(15);
            const file = new File([`<html><body><nav>NAVIGATION SECRET</nav><article>${Array.from({ length: 4 }, () => `<p>${article}</p>`).join('\n')}</article><script>throw Error('must not execute')</script></body></html>`], 'article.html', { type: 'text/html' });
            const result = await runtime.utils.extractTextFromHTML(file);
            expect(result).toContain(article.trim());
            expect(result).not.toMatch(/NAVIGATION SECRET|must not execute|<p>/);
        } finally { dom.window.close(); }
    });
    test.each(["import 'https://elsewhere.invalid/x.js'", "import '../../../../secret.js'", "import(foo)", "import(`./${foo}.js`)"] )('rejects unsupported module imports: %s', async source => {
        install({}, source);
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422 });
    });
    test('keeps upstream third-party path depth and distinct host module identities', async () => {
        install({}, `import { getContext } from '../../../st-context.js'; import { eventSource } from '../../../events.js'; import { t } from '../../../i18n.js'; import { lodash } from '../../../../lib.js';`);
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.base).toBe('https://extension.invalid/scripts/extensions/third-party/demo/');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/st-context.js');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/lib.js');
        expect(bundle.libraries.lodash).toContain('lodash');
        expect(bundle.libraries.moment).toContain('moment');
        expect(bundle.libraries.bowser).toContain('bowser');
    });
    test('defers unsupported literal host imports until invocation while blocking external dynamic imports', async () => {
        install({}, "export const optional=()=>import('../../../macros/engine/MacroRegistry.js');");
        const bundle = await readExtensionUi(session, 'local/demo');
        const unavailable = bundle.modules['https://extension.invalid/scripts/macros/engine/MacroRegistry.js'];
        expect(unavailable).toContain('throw new Error');
        expect(unavailable).toContain('Unsupported extension host module: /scripts/macros/engine/MacroRegistry.js');
        install({}, "import '../../../macros/engine/MacroRegistry.js';");
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422 });
        install({}, "export const external=()=>import('https://elsewhere.invalid/module.js');");
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422 });
    });
    test('packages explicit runtime data-model, streaming and World Info imports without executing them', async () => {
        install({}, `import { Prompt, PromptCollection } from '../../../PromptManager.js'; import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js'; import { SlashCommandNamedArgument } from '../../../slash-commands/SlashCommandArgument.js'; import { AbstractEventTarget } from '../../../slash-commands/AbstractEventTarget.js'; import { SlashCommandAbortController, SlashCommandAbortSignal } from '../../../slash-commands/SlashCommandAbortController.js'; import { getEventSourceStream } from '../../../sse-stream.js'; import { loadWorldInfo } from '../../../world-info.js';`);
        const bundle = await readExtensionUi(session, 'local/demo');
        for (const module of ['PromptManager.js', 'slash-commands/SlashCommandParser.js', 'slash-commands/SlashCommandArgument.js', 'slash-commands/AbstractEventTarget.js', 'slash-commands/SlashCommandAbortController.js', 'sse-stream.js', 'world-info.js']) expect(bundle.modules[bundle.entries[0]]).toContain(`https://extension.invalid/scripts/${module}`);
    });
    test('accepts static tokenizer imports at the upstream path for length-based client estimation', async () => {
        install({}, `import { getTokenCountAsync, getTokenCount, guesstimate } from '../../../tokenizers.js';`);
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/tokenizers.js');
    });
    test('packages Persona, reasoning and swipe-picker adapters at upstream import paths', async () => {
        install({}, `import { user_avatar, getUserAvatars, setUserAvatar } from '../../../personas.js'; import { extractReasoningFromData } from '../../../reasoning.js'; import { canOpenSwipePickerForMessage, canJumpToSwipeForMessage, initSwipePicker } from '../../../swipe-picker.js';`);
        const bundle = await readExtensionUi(session, 'local/demo');
        for (const module of ['personas.js', 'reasoning.js', 'swipe-picker.js']) expect(bundle.modules[bundle.entries[0]]).toContain(`https://extension.invalid/scripts/${module}`);
    });
    test('packages upstream account helpers without exposing legacy user-management routes', async () => {
        install({}, "import { isAdmin, getCurrentUserHandle, accountsEnabled } from '../../../user.js';");
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toContain('https://extension.invalid/scripts/user.js');
        install({}, "import '../../../users.js';");
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422 });
    });
    test('packages Author note metadata, device helpers and constants without granting chat access', async () => {
        install({}, `import { NOTE_MODULE_NAME, metadata_keys, shouldWIAddPrompt } from '../../../authors-note.js'; import { isMobile } from '../../../RossAscends-mods.js'; import { debounce_timeout } from '../../../constants.js';`);
        const bundle = await readExtensionUi(session, 'local/demo');
        for (const file of ['authors-note.js', 'RossAscends-mods.js', 'constants.js']) expect(bundle.modules[bundle.entries[0]]).toContain(`https://extension.invalid/scripts/${file}`);
    });
    test('rejects symlinks, oversized assets, traversal and no-UI manifests', async () => {
        install(); fs.unlinkSync(path.join(directory, 'index.js'));
        fs.writeFileSync(path.join(root, 'outside.js'), 'outside'); fs.symlinkSync(path.join(root, 'outside.js'), path.join(directory, 'index.js'));
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 404 });
        fs.unlinkSync(path.join(directory, 'index.js')); install({}, ' '.repeat(4 * 1024 * 1024 + 1));
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 413, message: 'Extension asset "index.js" exceeds 4 MiB.' });
        install({ js: '../outside.js' });
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 400 });
        install({ js: [] });
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 422 });
    });
    test('loads bundled JavaScript larger than 512 KiB through the inclusive 4 MiB boundary', async () => {
        const source = 'export const bundled = true;'.padEnd(4 * 1024 * 1024, ' ');
        expect(Buffer.byteLength(source)).toBe(4 * 1024 * 1024);
        install({}, source);
        const bundle = await readExtensionUi(session, 'local/demo');
        expect(bundle.modules[bundle.entries[0]]).toBe(source);
    });
    test('retains the aggregate source bound for individually valid assets', async () => {
        install({ css: 'style.css' }, ' '.repeat(3 * 1024 * 1024));
        fs.writeFileSync(path.join(directory, 'style.css'), ' '.repeat(1024 * 1024 + 1));
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 413, message: 'Extension UI exceeds 4 MiB.' });
    });
    test('keeps manifests bounded to 512 KiB', async () => {
        install({ description: 'x'.repeat(512 * 1024) });
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 413, message: 'Extension asset "manifest.json" exceeds 512 KiB.' });
    });
    test('rejects directory assets before reading them', async () => {
        install({ js: 'folder.js' });
        fs.mkdirSync(path.join(directory, 'folder.js'));
        await expect(readExtensionUi(session, 'local/demo')).rejects.toMatchObject({ status: 413, message: 'Extension asset "folder.js" is not a regular file.' });
    });
});

describe('scoped revision-checked settings bridge', () => {
    test('persists the official Tavern Helper namespace independently of its installation folder', () => {
        install({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner' });
        const current = readExtensionSettings(session, 'local/demo');
        expect(current.namespace).toBe('tavern_helper');
        saveExtensionSettings(session, 'local/demo', { enabled: true }, current.revision);
        const stored = JSON.parse(fs.readFileSync(path.join(session.directories.root, 'settings.json')));
        expect(stored.extension_settings.tavern_helper).toEqual({ enabled: true });
        expect(stored.extension_settings.demo.enabled).toBe(false);
        install({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', settings_namespace: 'alias' });
        expect(readExtensionSettings(session, 'local/demo').namespace).toBe('alias');
        install({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner-other' });
        expect(readExtensionSettings(session, 'local/demo').namespace).toBe('demo');
    });
    test('maps inventory IDs to settings namespaces, redacts credentials, preserves other fields and rejects stale writes', () => {
        install();
        const current = readExtensionSettings(session, 'local/demo');
        expect(current.namespace).toBe('demo'); expect(current.settings.api_key).toBe('[redacted]');
        const saved = saveExtensionSettings(session, 'local/demo', { enabled: true }, current.revision);
        expect(saved.revision).not.toBe(current.revision);
        const stored = JSON.parse(fs.readFileSync(path.join(session.directories.root, 'settings.json')));
        expect(stored.extension_settings.demo.api_key).toBe('hidden-value');
        expect(stored.extension_settings.demo.nested).toEqual({ keep: true });
        expect(stored.oai_settings.model).toBe('keep-provider');
        expect(() => saveExtensionSettings(session, 'local/demo', { enabled: false }, current.revision)).toThrow('Reload');
        expect(() => saveExtensionSettings(session, 'local/demo', { api_key: 'new' }, saved.revision)).toThrow('Credential');
        expect(() => saveExtensionSettings(session, 'local/demo', JSON.parse('{"__proto__":{"polluted":true}}'), saved.revision)).toThrow('reserved');
    });
    test('supports explicit namespace aliases but never arbitrary uninstalled IDs or reserved namespaces', () => {
        install({ settings_namespace: 'alias' });
        expect(readExtensionSettings(session, 'local/demo').namespace).toBe('alias');
        expect(() => readExtensionSettings(session, 'local/missing')).toThrow('not found');
        expect(() => readExtensionSettings(session, 'local/../demo')).toThrow('Invalid extension ID');
        install({ settings_namespace: '__proto__' });
        expect(() => readExtensionSettings(session, 'local/demo')).toThrow('Reserved');
    });
});
