// Browser-only entry. The build replaces the native platform's Node crypto and
// synthetic DOM seams; the actual source-derived engine and builtins are shared.
import { MacroEngine } from '../macro-runtime/compat/engine/MacroEngine.js';
import { MacroRegistry } from '../macro-runtime/compat/engine/MacroRegistry.js';
import { MacroEnvBuilder } from '../macro-runtime/compat/engine/MacroEnvBuilder.js';
import * as script from '../macro-runtime/compat/script.js';
import * as groupCards from '../macro-runtime/compat/group-cards.js';
import * as variables from '../macro-runtime/compat/variables.js';
import * as utils from '../macro-runtime/compat/utils.js';
import * as instruct from '../macro-runtime/compat/instruct.js';
import { initMacros, MacrosParser, evaluateMacros } from '../macro-runtime/compat/legacy.js';
import { activate, activeFrame, installRuntime, moment } from '../macro-runtime/platform.js';
import * as css from '@adobe/css-tools';
import { registerAuthorsNoteMacros } from '../macro-runtime/authors-note.js';

installRuntime({ script, groupCards, variables, utils, instruct, engine: MacroEngine, envBuilder: MacroEnvBuilder });
let initialized = false;
const builtinCallbacks = new WeakSet();
const execute = MacroRegistry.executeMacro.bind(MacroRegistry);
MacroRegistry.executeMacro = (call, options) => {
    const frame = activeFrame();
    if (++frame.operations > 10000) { frame.limitExceeded = true; throw Error('Macro operation limit exceeded.'); }
    if (['space', 'newline'].includes(String(call.name).toLowerCase()) && Number(call.args?.[0] ?? 1) > 1_048_576) { frame.limitExceeded = true; throw Error('Macro allocation limit exceeded.'); }
    const result = execute(call, options);
    if (typeof result === 'string' && result.length > 1_048_576) { frame.limitExceeded = true; throw Error('Macro output limit exceeded.'); }
    return result;
};
function initializeRuntime() {
    // Register both source engines against the neutral (legacy) platform once.
    // Starting with an experimental frame must not omit legacy state listeners.
    if (!initialized) {
        const previous = activate(null);
        try {
            initMacros();
            registerAuthorsNoteMacros();
            const env = {};
            MacrosParser.populateEnv(env);
            for (const value of Object.values(env)) if (typeof value === 'function') builtinCallbacks.add(value);
            initialized = true;
        } finally { activate(previous); }
    }
}
function evaluate(frame, content, args, legacy = false) {
    if (!content) return '';
    if (!legacy) content = typeof content === 'string' ? content : String(content);
    if (typeof content !== 'string' || content.length > 1_048_576) throw Error('Macro input exceeds its size limit or is not text.');
    initializeRuntime();
    const previous = activate(frame), locale = moment.locale(), previousNow = moment.now;
    const root = !frame.evaluationDepth;
    frame.evaluationDepth = (frame.evaluationDepth ?? 0) + 1;
    try {
        utils.resetNativeDateCache();
        if (root) { frame.operations = 0; frame.generatedCharacters = 0; }
        if (frame.locale) moment.locale(frame.locale);
        if (frame.now != null) moment.now = () => frame.now;
        const optionsObject = args[0] === undefined || args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0]);
        const originalPost = legacy ? args[1] : optionsObject ? args[0]?.postProcessFn : args[6];
        const postProcess = value => {
            if ((legacy || !frame.powerUser?.experimental_macro_engine) && ++frame.operations > 10000) { frame.limitExceeded = true; throw Error('Macro operation limit exceeded.'); }
            if (frame.limitExceeded) throw Error('Macro evaluation already exceeded its limit.');
            const result = typeof originalPost === 'function' ? originalPost(value) : value;
            const length = String(result ?? '').length;
            frame.generatedCharacters += length;
            if (length > 1_048_576 || frame.generatedCharacters > 8_388_608) { frame.limitExceeded = true; throw Error('Macro output budget exceeded.'); }
            return result;
        };
        if (legacy) args[1] = postProcess;
        else if (optionsObject) args[0] = { ...args[0], postProcessFn: postProcess };
        else args[6] = postProcess;
        const result = legacy ? evaluateMacros(content, ...args) : script.substituteParams(content, ...args);
        if (result.length > 1_048_576 || frame.limitExceeded) throw Error('Macro evaluation exceeded its output limit.');
        return result;
    } finally { frame.evaluationDepth--; activate(previous); moment.locale(locale); moment.now = previousNow; }
}
function substitute(frame, content, ...args) { return evaluate(frame, content, args); }
function evaluateLegacy(frame, content, env, postProcessFn) { return evaluate(frame, content, [env, postProcessFn], true); }
function macroRegistry(frame, method, args, bindBuiltin) {
    initializeRuntime();
    const previous = activate(frame);
    try {
        if (method === 'invokeBuiltin') return Reflect.apply(args[0], args[1], args[2]);
        if (method === 'get') {
            const value = MacrosParser.get(...args);
            return builtinCallbacks.has(value) ? bindBuiltin(value) : value;
        }
        if (method === 'populateEnv' && args[0] !== null && typeof args[0] === 'object') {
            // Intercept only source assignments; never enumerate caller getters.
            return MacrosParser.populateEnv(new Proxy(args[0], {
                set(target, key, value) { return Reflect.set(target, key, builtinCallbacks.has(value) ? bindBuiltin(value) : value, target); },
            }));
        }
        // Consume the iterator while the owning engine is active, not later in
        // another realm/frame. Registry values and callbacks retain identity.
        return method === Symbol.iterator ? Array.from(MacrosParser) : Reflect.apply(MacrosParser[method], MacrosParser, args);
    } finally { activate(previous); }
}
function collapseSourceCardNewlines(value) {
    return typeof value === 'string' ? value.replace(/\n+/g, '\n') : value;
}
function characterCardFieldsLazy(frame, chid) {
    // Keep the source lazy object's captured character and group overrides across reads.
    if (!initialized) substitute(frame, ' ');
    const previous = activate(frame);
    let fields;
    try { fields = script.getCharacterCardFieldsLazy({ chid }); }
    finally { activate(previous); }
    return Object.defineProperties({}, Object.fromEntries(Object.keys(fields).map(field => [field, {
        enumerable: true, configurable: true,
        get() {
            const previous = activate(frame);
            try {
                const value = fields[field];
                if (!frame.powerUser?.collapse_newlines || field === 'version') return value;
                return Array.isArray(value) ? value.map(collapseSourceCardNewlines) : collapseSourceCardNewlines(value);
            } finally { activate(previous); }
        },
    }])));
}
function groupCharacterCardsLazy(frame, group, characterId) {
    initializeRuntime();
    // Capture the queried catalog group without rebinding the current chat's
    // group macros. No field is evaluated while this temporary catalog is active.
    const groups = frame.groups;
    frame.groups = [group];
    const previous = activate(frame);
    let fields;
    try { fields = groupCards.getGroupCharacterCardsLazy(group.id, characterId); }
    finally { frame.groups = groups; activate(previous); }
    if (!fields) return null;
    return Object.defineProperties({}, Object.fromEntries(Object.keys(fields).map(field => [field, {
        enumerable: true, configurable: true,
        get() {
            const previous = activate(frame);
            try { return fields[field]; }
            finally { activate(previous); }
        },
    }])));
}
globalThis.__extensionDisplayLibrary = { substitute, evaluateMacros: evaluateLegacy, macroRegistry, characterCardFieldsLazy, groupCharacterCardsLazy, MacrosParser, css, exampleParser: instruct.parseExampleIntoIndividual };
