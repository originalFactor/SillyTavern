import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';
import { parseHTML } from 'linkedom';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const exports = {};
new Function('exports', outputText)(exports);
const install = exports.installExtensionCompatibility;
const executor = (...namedArgumentList) => ({ namedArgumentList });
const scope = { allVariableNames: ['shared', 'scoped', 'shared'] };
const project = values => values.map(({ value, description, type, typeIcon }) => ({ value, description, type, typeIcon }));
function fixture({ chat = [], metadata = {}, local = {}, global = {} } = {}) {
    const snapshot = { bound: true, chat, chatMetadata: metadata };
    const reads = [];
    const modules = install({}, {
        unsupported: name => { throw Error(`Unsupported: ${name}`); },
        getChatSnapshot: () => snapshot,
        readVariables: source => { reads.push(source); return source === 'chat' ? local : global; },
    });
    return { providers: modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders, modules, reads, snapshot };
}

describe('source browser common enum suggestions', () => {
    test('keeps scope/local/global precedence and key enumeration without reading values or evaluating macros', () => {
        const local = { shared: '{{incvar::counter}}', local: 'not evaluated' }, global = { shared: 'global', local: 'global', global: 'value' };
        Object.defineProperty(local, 'getter', { enumerable: true, get() { throw Error('Values must not be read'); } });
        const { providers, reads } = fixture({ local, global });
        expect(project(providers.variables(['global', 'local'], 'scope')(executor(), scope))).toEqual([
            { value: 'shared', description: null, type: 'variable', typeIcon: 'S' },
            { value: 'scoped', description: null, type: 'variable', typeIcon: 'S' },
            { value: 'local', description: null, type: 'name', typeIcon: 'L' },
            { value: 'getter', description: null, type: 'name', typeIcon: 'L' },
            { value: 'global', description: null, type: 'macro', typeIcon: 'G' },
        ]);
        expect(reads).toEqual(['chat', 'global']);
        expect(providers.variables('global')(executor(), scope).map(item => item.value)).toEqual(['shared', 'local', 'global']);
        expect(providers.variables()(executor())).toEqual([]);
        expect(providers.variables('unknown')(executor())).toEqual([]);
        expect(local.shared).toBe('{{incvar::counter}}');
    });

    test('retains dynamic name/number acceptance and identity value providers', () => {
        const { providers } = fixture();
        const values = providers.numbersAndVariables(executor(), scope), [variable, number] = values.slice(-2);
        expect(values.slice(0, -2).map(item => item.value)).toEqual(['shared', 'scoped']);
        for (const input of ['', '_name123', '123']) expect(variable.matchProvider(input)).toBe(true);
        for (const input of ['two words', 'é', '-2']) expect(variable.matchProvider(input)).toBe(false);
        for (const input of ['', ' ', '-2', '.5', '1e3', '0xff', 'Infinity']) expect(number.matchProvider(input)).toBe(true);
        for (const input of ['NaN', '1two', '--1']) expect(number.matchProvider(input)).toBe(false);
        for (const item of [variable, number]) expect(item.valueProvider(' 1e3 ')).toBe(' 1e3 ');
    });

    test('enumerates complete history beyond mounted-page limits with exact speaker prefixes and role icons', () => {
        const chat = Array.from({ length: 650 }, (_, index) => ({ name: index === 649 ? 'Ada' : 'Other', mes: `row ${index}` }));
        chat[0].is_user = true; chat[1].is_system = true; chat[2].is_user = true; chat[2].is_system = true;
        const { providers, modules } = fixture({ chat, global: { shared: 'global' } });
        const values = providers.messages({ allowIdAfter: true, allowVars: true })(executor({ name: 'name', value: 'Ada' }), scope);
        expect(project(values)).toEqual([
            { value: '649', description: 'Ada: row 649', type: 'number', typeIcon: '🤖' },
            { value: '650', description: '>> After Last Message >>', type: 'enum', typeIcon: '➕' },
            { value: 'shared', description: null, type: 'variable', typeIcon: 'S' },
            { value: 'scoped', description: null, type: 'variable', typeIcon: 'S' },
        ]);
        expect(providers.messages()(executor()).slice(0, 3).map(item => item.typeIcon)).toEqual(['👤', '⚙️', '👤']);
        expect(providers.messages()(executor({ name: 'name', value: 'ada' }))).toEqual([]);
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['reasoning-get'];
        expect(command.unnamedArgumentList[0].enumProvider(executor(), scope).at(-1).value).toBe('649');
    });

    test('preserves source optional after-last IDs on empty and filtered histories without deduplicating appended variables', () => {
        const { providers } = fixture({ global: { 0: 'value' } });
        expect(project(providers.messages({ allowIdAfter: true, allowVars: true })(executor(), { allVariableNames: [] }))).toEqual([
            { value: '0', description: '>> After Last Message >>', type: 'enum', typeIcon: '➕' },
            { value: '0', description: null, type: 'macro', typeIcon: 'G' },
        ]);
        expect(providers.messages()(executor())).toEqual([]);
    });

    test('deduplicates name/icon pairs before stable case/accent-insensitive sorting and retains system-as-assistant names', () => {
        const chat = [
            { name: 'Zed' }, { name: 'Áda' }, { name: 'ada' }, { name: 'Ada', is_system: true },
            { name: 'Áda', is_user: true }, { name: 'Áda', is_system: true }, { name: 'Ada' }, { name: '' },
        ];
        const { providers } = fixture({ chat });
        expect(project(providers.messageNames())).toEqual([
            { value: '', description: null, type: 'enum', typeIcon: '🤖' },
            { value: 'Áda', description: null, type: 'enum', typeIcon: '🤖' },
            { value: 'ada', description: null, type: 'enum', typeIcon: '🤖' },
            { value: 'Ada', description: null, type: 'enum', typeIcon: '🤖' },
            { value: 'Áda', description: null, type: 'enum', typeIcon: '👤' },
            { value: 'Zed', description: null, type: 'enum', typeIcon: '🤖' },
        ]);
        expect(chat.map(item => item.name)).toEqual(['Zed', 'Áda', 'ada', 'Ada', 'Áda', 'Áda', 'Ada', '']);
    });

    test('describes media indexes using source ID precedence and title/icon fallbacks without loading media', () => {
        const { providers } = fixture({ chat: [
            { extra: { title: 'Message title', media: [{ type: 'image', title: 'Image title' }, { type: 'audio' }, { type: 'unknown', title: '' }] } },
            { extra: { media: [{ type: 'video' }] } },
            {},
        ] });
        expect(project(providers.messageMedia()(executor()))).toEqual([
            { value: '0', description: 'Image title', type: 'enum', typeIcon: '🖼️' },
            { value: '1', description: 'Message title', type: 'enum', typeIcon: '📄' },
            { value: '2', description: 'Message title', type: 'enum', typeIcon: '📄' },
        ]);
        expect(project(providers.messageMedia()(executor({ name: 'mesId', value: '1' }, { name: 'id', value: '0' })))).toEqual([
            { value: '0', description: '[Untitled]', type: 'enum', typeIcon: '🎥' },
        ]);
        for (const id of ['2', '3', '-1', '1.5', 'NaN', 'Infinity']) expect(providers.messageMedia()(executor({ name: 'id', value: id }))).toEqual([]);
    });

    test('describes stored injection roles/positions and literal macros without executing them', () => {
        const script_injects = Object.freeze({
            later: Object.freeze({ value: '{{incvar::counter}}', position: 1, depth: 2, role: 1, scan: true }),
            unknown: Object.freeze({ value: '<b>Literal</b>', position: 99, depth: 0, role: 99 }),
            default: Object.freeze({ value: 'Default', position: -1, depth: 3 }),
        });
        const { providers, reads } = fixture({ metadata: Object.freeze({ script_injects }) });
        expect(project(providers.injects())).toEqual([
            { value: 'later', description: '👤[Inject](IN_CHAT, depth: 2, scan: true) {{incvar::counter}}', type: 'enum', typeIcon: '💉' },
            { value: 'unknown', description: '◊[Inject](unknown, depth: 0, scan: false) <b>Literal</b>', type: 'enum', typeIcon: '💉' },
            { value: 'default', description: '⚙️[Inject](NONE, depth: 3, scan: false) Default', type: 'enum', typeIcon: '💉' },
        ]);
        expect(reads).toEqual([]);
        expect(fixture().providers.injects()).toEqual([]);
    });

    test('does not retain mutable output objects or stale variable/chat snapshots', () => {
        const local = { before: 'one' }, chat = [{ name: 'Ada', mes: 'Before' }];
        const { providers } = fixture({ local, chat });
        const first = providers.messages()(executor()); first[0].description = 'mutated'; first.push(first[0]);
        local.after = 'two'; chat[0] = { name: 'Bea', mes: 'After' };
        expect(providers.messages()(executor()).map(item => item.description)).toEqual(['Bea: After']);
        expect(providers.variables('local')(executor()).map(item => item.value)).toEqual(['before', 'after']);
    });

    test('keeps exact duplicate Persona names and uses keys only when requested, with fresh approved snapshots', async () => {
        let names = { 'first.png': 'Twin', 'second.png': 'Twin', 'case.png': 'TWIN', 'literal.png': '{{user}}', 'empty.png': '' };
        const modules = install({}, { sourcePersonas: true,
            unsupported: name => { throw Error(`Denied: ${name}`); },
            request: async () => ({ selectedId: 'first.png', username: 'Owner', personas: Object.entries(names).map(([id, name]) => ({ id, name })), powerUser: { personas: names } }),
        });
        const providers = modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders;
        const keyed = providers.personas({ allowPersonaKey: true });
        expect(() => keyed()).toThrow('not loaded or authorized');
        await modules['/scripts/personas.js'].initialize();
        const expected = ['Twin', 'Twin', 'TWIN', '{{user}}', ''].map(value => ({ value, description: null, type: 'name', typeIcon: '🧙‍♂️' }));
        expect(project(providers.personas()())).toEqual(expected);
        expect(project(keyed())).toEqual(expected.map((entry, index) => index < 2 ? { ...entry, value: index ? 'second.png' : 'first.png', description: 'Twin' } : entry));
        const previous = keyed(); previous[0].value = 'changed by consumer';
        expect(keyed()[0].value).toBe('first.png');
        names = { 'first.png': 'Unique', 'second.png': 'Twin' };
        await modules['/scripts/personas.js'].initialize();
        expect(project(keyed())).toEqual(['Unique', 'Twin'].map(value => ({ value, description: null, type: 'name', typeIcon: '🧙‍♂️' })));
        const denied = install({}, { unsupported: name => { throw Error(`Denied: ${name}`); }, request: async () => ({ selectedId: '', username: 'Owner', personas: [], powerUser: { personas: {} } }) });
        await denied['/scripts/personas.js'].initialize();
        expect(() => denied['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders.personas()()).toThrow('not loaded or authorized');
    });

    test('enumerates every approved World Info name in snapshot order without loading book content', async () => {
        let names = ['Z lore', '{{user}}', 'A lore', 'Z lore'];
        const requests = [];
        const modules = install({}, { unsupported: name => { throw Error(`Denied: ${name}`); }, request: async operation => {
            requests.push(operation); return { names, selected: [], settings: {} };
        } });
        const provider = modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders.worlds;
        expect(() => provider()).toThrow('catalog snapshot is not loaded');
        await modules['/scripts/world-info.js'].initialize();
        expect(project(provider())).toEqual(names.map(value => ({ value, description: null, type: 'name', typeIcon: '🌐' })));
        provider()[0].value = 'changed by consumer'; expect(provider()[0].value).toBe('Z lore');
        names = []; await modules['/scripts/world-info.js'].initialize(); expect(provider()).toEqual([]);
        names = ['New']; await modules['/scripts/world-info.js'].initialize(); expect(provider()[0].value).toBe('New');
        expect(requests).toEqual(['worldInfo.snapshot', 'worldInfo.snapshot', 'worldInfo.snapshot']);
    });

    test('reads background names from current DOM in source order, retaining duplicates and whitespace without loading files', () => {
        const { window, document } = parseHTML('<html><body><div class="bg_example" bgfile="z.png"></div><div class="bg_example"></div><div class="bg_example" bgfile=""></div><div class="bg_example" bgfile=" "></div><div class="bg_example" bgfile="z.png"></div><div bgfile="not-a-background.png"></div></body></html>');
        const modules = install(window, {
            unsupported: name => { throw Error(`Denied: ${name}`); },
            request: () => { throw Error('Background suggestions requested native files'); },
        });
        const { backgrounds } = modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders;
        expect(project(backgrounds())).toEqual(['z.png', ' ', 'z.png'].map(value => ({ value, description: null, type: 'enum', typeIcon: '◊' })));
        const old = backgrounds(); old[0].value = 'detached';
        document.querySelector('.bg_example').setAttribute('bgfile', 'a.png');
        expect(backgrounds().map(item => item.value)).toEqual(['a.png', ' ', 'z.png']);
        for (const node of document.querySelectorAll('.bg_example')) node.remove();
        expect(backgrounds()).toEqual([]);
        expect(() => fixture().providers.backgrounds()).toThrow('browser DOM is not bound');
    });

    test('keeps registration lazy and rejects unavailable authorized data rather than fabricating empty catalogs', () => {
        const modules = install({}, { unsupported: name => { throw Error(`Denied: ${name}`); } });
        const providers = modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders;
        expect(providers.variables('scope')(executor(), scope).map(item => item.value)).toEqual(['shared', 'scoped']);
        for (const type of ['local', 'global', 'all']) expect(() => providers.variables(type)(executor(), scope)).toThrow('authorized');
        for (const type of ['messages', 'messageMedia']) {
            const provider = providers[type]();
            expect(() => provider(executor(), scope)).toThrow('complete authorized chat snapshot');
        }
        for (const type of ['messageNames', 'injects']) expect(() => providers[type]()).toThrow('complete authorized chat snapshot');
        const denied = fixture();
        denied.snapshot.chat = [];
        expect(denied.providers.messages()(executor())).toEqual([]);
    });
});
