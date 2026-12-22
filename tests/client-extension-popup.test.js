import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/core.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const implementation = {};
new Function('exports', outputText)(implementation);
// Exercise the serialized installer, not a function retaining module-scope helpers.
const install = new Function(`return (${implementation.installExtensionRuntime.toString()});`)();
const focusStates = new WeakMap();
const settle = () => new Promise(resolve => setImmediate(resolve));

function dispatch(target, type, properties = {}) {
    const event = new target.ownerDocument.defaultView.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, properties);
    target.dispatchEvent(event);
    return event;
}
function enter(target, modifiers = {}) {
    return dispatch(target, 'keydown', { key: 'Enter', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, ...modifiers });
}
function escape(popup) {
    // Native dialogs turn an unhandled Escape key into a cancel event.
    const event = dispatch(popup.dlg, 'keydown', { key: 'Escape' });
    return event.defaultPrevented ? event : dispatch(popup.dlg, 'cancel');
}
function escapeAt(popup, now) {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try { return escape(popup); } finally { clock.mockRestore(); }
}
function runtime(overrides = {}) {
    const { window, document } = parseHTML('<html><head></head><body><button id="opener">Open</button></body></html>');
    const focus = { active: document.body };
    focusStates.set(document, focus);
    Object.defineProperty(document, 'activeElement', { get: () => focus.active });
    // Linkedom deliberately has no focus navigation or native modal implementation.
    // Model only connected-element focus/focusin and dialog open/close restoration.
    Object.defineProperty(window.HTMLElement.prototype, 'focus', {
        configurable: true,
        value() {
            const state = focusStates.get(this.ownerDocument);
            if (!state || !this.isConnected || this.disabled || state.active === this) return;
            state.active = this;
            dispatch(this, 'focusin');
        },
    });
    const createElement = document.createElement.bind(document);
    const frames = [];
    Object.defineProperty(window, 'requestAnimationFrame', { configurable: true, value: callback => { frames.push(callback); return frames.length; } });
    const nextFrame = async () => { for (const callback of frames.splice(0)) callback(); await settle(); };
    document.createElement = (name, ...args) => {
        const element = createElement(name, ...args);
        if (name.toLowerCase() !== 'dialog') return element;
        let previousFocus;
        Object.defineProperty(element, 'open', { get: () => element.hasAttribute('open') });
        element.showModal = jest.fn(() => {
            previousFocus = document.activeElement;
            element.setAttribute('open', '');
        });
        element.close = jest.fn(() => {
            if (!element.open) return;
            element.removeAttribute('open');
            previousFocus?.focus();
            dispatch(element, 'close');
        });
        return element;
    };
    const diagnostic = jest.fn();
    const unsupported = jest.fn(name => { throw Error(`Unsupported: ${name}`); });
    const { popup } = install(window, { clean: value => value, diagnostic, unsupported, shouldSendOnEnter: () => true, ...overrides }, {}, 'en-US');
    document.querySelector('#opener').focus();
    return { ...popup, window, document, diagnostic, unsupported, frames, nextFrame };
}

describe('source popup result-control interactions', () => {
    test.each([
        ['42', 'click', 42],
        ['-2.5', 'click', -2.5],
        ['0x10', 'click', 16],
        ['null', 'click', null],
        ['1001', 'chosen', 1001],
    ])('completes existing body data-result=%s on %s exactly once', async (attribute, eventType, expected) => {
        const { Popup, POPUP_TYPE, document, diagnostic } = runtime();
        const body = document.createElement('div');
        body.innerHTML = `<button data-result="${attribute}" data-result-event="${eventType}"><span>Choose</span></button>`;
        const action = jest.fn();
        body.firstElementChild.addEventListener(eventType, action);
        const onClosing = jest.fn(() => true), onClose = jest.fn();
        const popup = new Popup(body, POPUP_TYPE.TEXT, '', { onClosing, onClose });
        const shown = popup.show();
        if (eventType !== 'click') {
            dispatch(body.querySelector('span'), 'click');
            expect(popup.dlg.open).toBe(true);
            expect(onClosing).not.toHaveBeenCalled();
        }
        dispatch(body.querySelector('span'), eventType);
        expect(await shown).toBe(expected);
        expect(popup.result).toBe(expected);
        expect(action).toHaveBeenCalledTimes(1);
        expect(onClosing).toHaveBeenCalledTimes(1);
        expect(onClosing).toHaveBeenCalledWith(popup);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(popup.dlg.close).toHaveBeenCalledTimes(1);
        expect(popup.dlg.isConnected).toBe(false);
        expect(Popup.util.lastResult).toEqual({ result: expected, value: expected, inputResults: undefined });
        expect(diagnostic).not.toHaveBeenCalled();
    });

    test.each(['invalid', 'NaN', '1tail'])('rejects invalid body result %s without opening or registering a popup', attribute => {
        const { Popup, POPUP_TYPE, document } = runtime();
        expect(() => new Popup(`<button data-result="${attribute}">Invalid</button>`, POPUP_TYPE.TEXT)).toThrow('Invalid result control');
        expect(Popup.util.popups).toEqual([]);
        expect(document.querySelector('dialog')).toBeNull();
    });

    test('runs a custom click action once with its event/receiver and preserves input results and callbacks', async () => {
        const { Popup, POPUP_TYPE, document, diagnostic } = runtime();
        const actionCalls = [];
        const onClosing = jest.fn(() => true), onClose = jest.fn();
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'saved text', {
            onClosing, onClose,
            customButtons: [{ text: 'Apply', icon: 'fa-check', result: 1001, action(event) { actionCalls.push({ element: this, event }); } }],
            customInputs: [{ id: 'notify', defaultState: true }, { id: 'count', type: 'number', defaultState: 3 }],
        });
        const shown = popup.show();
        const button = popup.dlg.querySelector('[data-result="1001"]');
        const event = dispatch(button, 'click');
        expect(await shown).toBe('saved text');
        expect(actionCalls).toEqual([{ element: button, event }]);
        expect(popup.result).toBe(1001);
        expect(popup.inputResults).toEqual(new Map([['notify', true], ['count', '3']]));
        expect(onClosing).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(document.querySelector('#opener'));
        expect(diagnostic).not.toHaveBeenCalled();
    });

    test('undefined body and custom results never close on click or Enter, but custom actions still run once', async () => {
        const { Popup, POPUP_TYPE } = runtime();
        const action = jest.fn(), onClosing = jest.fn(() => true);
        const popup = new Popup('<button class="result-control" data-result="undefined">Body action</button>', POPUP_TYPE.TEXT, '', {
            onClosing, customButtons: [{ text: 'Custom action', action }],
        });
        const shown = popup.show();
        const controls = [...popup.dlg.querySelectorAll('[data-result="undefined"]')];
        expect(controls).toHaveLength(2);
        for (const control of controls) {
            dispatch(control, 'click');
            control.focus();
            expect(enter(control).defaultPrevented).toBe(false);
            expect(popup.dlg.open).toBe(true);
            expect(popup.result).toBeUndefined();
        }
        expect(action).toHaveBeenCalledTimes(1);
        expect(onClosing).not.toHaveBeenCalled();
        await popup.completeCancelled();
        expect(await shown).toBeNull();
    });
});

describe('source popup focus and keyboard completion', () => {
    test('focuses the main input before onOpen and restores the opener on close', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const onOpen = jest.fn(popup => { expect(document.activeElement).toBe(popup.mainInput); });
        const popup = new Popup('Name', POPUP_TYPE.INPUT, 'Ada', { onOpen });
        const shown = popup.show();
        expect(onOpen).toHaveBeenCalledTimes(1);
        expect(popup.mainInput.hasAttribute('autofocus')).toBe(true);
        expect(popup.mainInput.getAttribute('tabindex')).toBe('0');
        expect(popup.lastFocus).toBe(popup.mainInput);
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        expect(await shown).toBe('Ada');
        expect(document.activeElement).toBe(document.querySelector('#opener'));
    });

    test('honors existing autofocus and implements both setAutoFocus modes without stealing focus while preparing', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const popup = new Popup('<input type="text" autofocus>', POPUP_TYPE.INPUT, 'main');
        const shown = popup.show();
        const bodyInput = popup.content.querySelector('input');
        expect(document.activeElement).toBe(bodyInput);
        bodyInput.removeAttribute('autofocus');
        popup.setAutoFocus({ applyAutoFocus: true });
        expect(popup.mainInput.hasAttribute('autofocus')).toBe(true);
        expect(document.activeElement).toBe(bodyInput);
        popup.setAutoFocus();
        expect(document.activeElement).toBe(popup.mainInput);
        await popup.completeAffirmative();
        expect(await shown).toBe('main');
    });

    test('focuses the default native/custom button rather than a matching body control', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const popup = new Popup('<button data-result="7">Body choice</button>', POPUP_TYPE.TEXT, '', {
            defaultResult: 7, customButtons: [{ text: 'Default choice', result: 7 }],
        });
        const shown = popup.show();
        const buttons = popup.dlg.querySelectorAll('[data-result="7"]');
        expect(document.activeElement).toBe(buttons[1]);
        buttons[0].focus();
        popup.setAutoFocus();
        expect(document.activeElement).toBe(buttons[1]);
        expect(enter(buttons[1]).defaultPrevented).toBe(true);
        expect(await shown).toBe(7);
    });

    test('honors a custom input autofocus and returns the default result from its Enter', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const popup = new Popup('Options', POPUP_TYPE.TEXT, '', {
            defaultResult: 0, cancelButton: true,
            customInputs: [{ id: 'note', type: 'text', defaultState: 'remember', autoFocus: true }],
        });
        const shown = popup.show();
        const note = popup.dlg.querySelector('#note');
        expect(document.activeElement).toBe(note);
        expect(enter(note).defaultPrevented).toBe(true);
        expect(await shown).toBe(0);
        expect(popup.inputResults.get('note')).toBe('remember');
    });

    test.each([{ altKey: true }, { shiftKey: true }, { ctrlKey: true, altKey: true }, { ctrlKey: true, shiftKey: true }])('ignores Enter modifiers %p', async modifiers => {
        const { Popup, POPUP_TYPE } = runtime();
        const onClosing = jest.fn(() => true);
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'retained', { onClosing });
        const shown = popup.show();
        expect(enter(popup.mainInput, modifiers).defaultPrevented).toBe(false);
        expect(popup.dlg.open).toBe(true);
        expect(onClosing).not.toHaveBeenCalled();
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        expect(await shown).toBe('retained');
    });

    test.each([{ ctrlKey: true }, { metaKey: true }])('accepts the source single-line Enter modifiers %p', async modifiers => {
        const { Popup, POPUP_TYPE } = runtime();
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'accepted');
        const shown = popup.show();
        expect(enter(popup.mainInput, modifiers).defaultPrevented).toBe(true);
        expect(await shown).toBe('accepted');
    });

    test.each(['main', 'custom-text'])('requires Control for %s when the main popup input is multiline', async target => {
        const { Popup, POPUP_TYPE } = runtime();
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'line one\nline two', {
            rows: 3, customInputs: [{ id: 'extra', type: 'text', defaultState: 'extra' }],
        });
        const shown = popup.show();
        const control = target === 'main' ? popup.mainInput : popup.dlg.querySelector('#extra');
        control.focus();
        expect(enter(control).defaultPrevented).toBe(false);
        expect(enter(control, { metaKey: true }).defaultPrevented).toBe(false);
        expect(popup.dlg.open).toBe(true);
        expect(enter(control, { ctrlKey: true }).defaultPrevented).toBe(true);
        expect(await shown).toBe('line one\nline two');
    });

    test('uses mainInput rows, not a custom textarea rows, for the source multiline rule', async () => {
        const { Popup, POPUP_TYPE } = runtime();
        const popup = new Popup('Notes', POPUP_TYPE.TEXT, '', { customInputs: [{ id: 'notes', type: 'textarea', rows: 4, autoFocus: true }] });
        const shown = popup.show();
        expect(enter(popup.dlg.querySelector('#notes')).defaultPrevented).toBe(true);
        expect(await shown).toBe(1);
    });

    test.each([
        ['disabled', () => false], ['unavailable snapshot', () => undefined], ['unbound host', undefined],
    ])('does not send text/textarea Enter with %s preference, even with Control', async (_label, shouldSendOnEnter) => {
        const { Popup, POPUP_TYPE } = runtime({ shouldSendOnEnter });
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'unchanged', { customInputs: [{ id: 'text', type: 'text' }, { id: 'area', type: 'textarea' }] });
        const shown = popup.show();
        for (const control of [popup.mainInput, popup.dlg.querySelector('#text'), popup.dlg.querySelector('#area')]) {
            control.focus();
            expect(enter(control).defaultPrevented).toBe(false);
            expect(enter(control, { ctrlKey: true }).defaultPrevented).toBe(false);
            expect(popup.dlg.open).toBe(true);
        }
        dispatch(popup.dlg.querySelector('[data-result="1"]'), 'click');
        expect(await shown).toBe('unchanged');
    });

    test('reads the current preference rather than caching approval when the popup opens', async () => {
        let allowed = false;
        const { Popup, POPUP_TYPE } = runtime({ shouldSendOnEnter: () => allowed });
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'approved later');
        const shown = popup.show();
        expect(enter(popup.mainInput).defaultPrevented).toBe(false);
        allowed = true;
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        expect(await shown).toBe('approved later');
    });

    test('ignores ordinary focusable controls/checkboxes but permits number inputs without send-on-enter', async () => {
        const { Popup, POPUP_TYPE } = runtime({ shouldSendOnEnter: () => false });
        const popup = new Popup('<button>Unrelated action</button>', POPUP_TYPE.TEXT, '', {
            customInputs: [{ id: 'check' }, { id: 'number', type: 'number', defaultState: 4 }],
        });
        const shown = popup.show();
        for (const control of [popup.content.querySelector('button'), popup.dlg.querySelector('#check')]) {
            control.focus();
            expect(enter(control).defaultPrevented).toBe(false);
            expect(popup.dlg.open).toBe(true);
        }
        const number = popup.dlg.querySelector('#number');
        number.focus();
        expect(enter(number).defaultPrevented).toBe(true);
        expect(await shown).toBe(1);
        expect(popup.inputResults.get('number')).toBe('4');
    });

    test('preserves explicit null defaults for button focus and the source numeric Enter fallback', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const input = new Popup('Edit', POPUP_TYPE.INPUT, 'not accepted', { defaultResult: null });
        const inputShown = input.show();
        expect(enter(input.mainInput).defaultPrevented).toBe(true);
        expect(await inputShown).toBe(false);
        expect(input.result).toBe(0);

        const text = new Popup('Choose', POPUP_TYPE.TEXT, '', {
            defaultResult: null, customButtons: [{ text: 'Dismiss', result: null }],
        });
        const textShown = text.show();
        const cancel = text.dlg.querySelector('[data-result="null"]');
        expect(document.activeElement).toBe(cancel);
        dispatch(cancel, 'click');
        expect(await textShown).toBeNull();
    });

    test.each([{ altKey: true }, { shiftKey: true }, { ctrlKey: true, shiftKey: true }])('does not let native button activation bypass ignored Enter modifiers %p', async modifiers => {
        const { Popup, POPUP_TYPE } = runtime();
        const action = jest.fn();
        const popup = new Popup('Choose', POPUP_TYPE.TEXT, '', { customButtons: [{ text: 'Custom', result: 1001, action }] });
        const shown = popup.show();
        const button = popup.dlg.querySelector('[data-result="1001"]');
        button.focus();
        const event = enter(button, modifiers);
        // Model the browser's default Enter activation, which linkedom does not implement.
        if (!event.defaultPrevented) dispatch(button, 'click');
        expect(popup.dlg.open).toBe(true);
        expect(popup.result).toBeUndefined();
        expect(action).not.toHaveBeenCalled();
        expect(enter(button).defaultPrevented).toBe(true);
        expect(await shown).toBe(1001);
        expect(action).not.toHaveBeenCalled();
    });

    test.each([0, 1001])('uses focused button result %s rather than the default without firing its click action', async selected => {
        const { Popup, POPUP_TYPE } = runtime({ shouldSendOnEnter: () => false });
        const action = jest.fn();
        const popup = new Popup('Choose', POPUP_TYPE.CONFIRM, '', { customButtons: [{ text: 'Custom', result: 1001, action }] });
        const shown = popup.show();
        const button = popup.dlg.querySelector(`[data-result="${selected}"]`);
        button.focus();
        expect(enter(button).defaultPrevented).toBe(true);
        expect(await shown).toBe(selected);
        expect(action).not.toHaveBeenCalled();
    });

    test('only handles the active nested popup and restores the parent last focused control', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const parent = new Popup('Parent', POPUP_TYPE.INPUT, 'parent', { customInputs: [{ id: 'parent-note', type: 'text' }] });
        const parentShown = parent.show();
        const parentNote = parent.dlg.querySelector('#parent-note');
        parentNote.focus();
        const child = new Popup('Child', POPUP_TYPE.CONFIRM, '', { defaultResult: 0 });
        const childShown = child.show();
        const childButton = child.dlg.querySelector('[data-result="0"]');
        expect(document.activeElement).toBe(childButton);
        expect(enter(parent.dlg).defaultPrevented).toBe(false);
        expect(parent.result).toBeUndefined();
        expect(enter(childButton).defaultPrevented).toBe(true);
        expect(await childShown).toBe(0);
        expect(parent.dlg.open).toBe(true);
        expect(document.activeElement).toBe(parentNote);
        expect(Popup.util.getTopmostModalLayer()).toBe(parent.dlg);
        expect(enter(parentNote).defaultPrevented).toBe(true);
        expect(await parentShown).toBe('parent');
    });
});

describe('source popup close prevention and Escape', () => {
    test('retains keyboard completion after an asynchronous veto and restores focus after a stray native close', async () => {
        const { Popup, POPUP_TYPE, document, diagnostic } = runtime();
        const onClosing = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        const onClose = jest.fn();
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'first', {
            onClosing, onClose, customInputs: [{ id: 'note', type: 'text', defaultState: 'first note' }],
        });
        const shown = popup.show();
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        await settle();
        expect(popup.dlg.open).toBe(true);
        expect(popup.result).toBeUndefined();
        expect(popup.value).toBeUndefined();
        expect(popup.inputResults).toBeUndefined();
        expect(Popup.util.lastResult).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        popup.dlg.close();
        expect(popup.dlg.open).toBe(true);
        expect(document.activeElement).toBe(popup.mainInput);
        popup.mainInput.value = 'second';
        popup.dlg.querySelector('#note').value = 'second note';
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        expect(await shown).toBe('second');
        expect(onClosing).toHaveBeenCalledTimes(2);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(popup.inputResults.get('note')).toBe('second note');
        expect(Popup.util.popups).toEqual([]);
        expect(diagnostic).not.toHaveBeenCalled();
    });

    test('keeps parent focus and second completion usable when onClosing opens a nested popup then vetoes', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        let child;
        const onClosing = jest.fn(async () => {
            if (onClosing.mock.calls.length > 1) return true;
            child = new Popup('Discard changes?', POPUP_TYPE.CONFIRM);
            await child.show();
            return false;
        });
        const parent = new Popup('Edit', POPUP_TYPE.INPUT, 'retained', { onClosing });
        const shown = parent.show();
        enter(parent.mainInput);
        expect(child.dlg.open).toBe(true);
        expect(document.activeElement.closest('.popup')).toBe(child.dlg);
        await child.completeNegative();
        await settle();
        expect(parent.result).toBeUndefined();
        expect(parent.dlg.open).toBe(true);
        expect(document.activeElement).toBe(parent.mainInput);
        enter(parent.mainInput);
        expect(await shown).toBe('retained');
    });

    test('Escape cancels through the native cancel event without leaking it or double-closing', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const bubbled = jest.fn(), onClosing = jest.fn(() => true), onClose = jest.fn();
        document.body.addEventListener('cancel', bubbled);
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'not accepted', { onClosing, onClose });
        const shown = popup.show();
        expect(escape(popup).defaultPrevented).toBe(true);
        expect(await shown).toBeNull();
        expect(popup.result).toBeNull();
        expect(onClosing).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(bubbled).not.toHaveBeenCalled();
    });

    test('allowEscapeClose=false blocks cancel and native close but still permits explicit cancellation', async () => {
        const { Popup, POPUP_TYPE, document } = runtime();
        const onClosing = jest.fn(() => true);
        const popup = new Popup('Blocking', POPUP_TYPE.INPUT, 'keep', { allowEscapeClose: false, onClosing });
        const shown = popup.show();
        expect(escape(popup).defaultPrevented).toBe(true);
        expect(popup.dlg.open).toBe(true);
        expect(onClosing).not.toHaveBeenCalled();
        popup.dlg.close();
        expect(popup.dlg.open).toBe(true);
        expect(document.activeElement).toBe(popup.mainInput);
        await popup.completeCancelled();
        expect(await shown).toBeNull();
        expect(onClosing).toHaveBeenCalledTimes(1);
    });

    test('requires two Escape presses strictly within 500ms and defers exactly one force-close confirmation', async () => {
        const { Popup, POPUP_TYPE, document, frames, nextFrame, diagnostic } = runtime();
        const onClosing = jest.fn(() => true), onClose = jest.fn();
        const popup = new Popup('Blocking work', POPUP_TYPE.INPUT, 'retained', { allowEscapeClose: false, onClosing, onClose });
        const shown = popup.show();
        escapeAt(popup, 10_000);
        escapeAt(popup, 10_500);
        expect(frames).toEqual([]);
        escapeAt(popup, 10_999);
        escapeAt(popup, 11_000);
        expect(frames).toHaveLength(1);
        expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
        expect(onClosing).not.toHaveBeenCalled();
        await nextFrame();
        const confirmation = Popup.util.popups.at(-1);
        expect(confirmation).not.toBe(popup);
        expect(confirmation.content.querySelector('h3').textContent).toBe('Force-close Blocking Popup');
        expect(confirmation.content.textContent).toContain('inconsistent state');
        expect(confirmation.dlg.querySelector('[data-result="1"]').textContent).toBe('Force Close');
        expect(document.activeElement).toBe(confirmation.dlg.querySelector('[data-result="1"]'));
        await confirmation.completeAffirmative();
        expect(await shown).toBeNull();
        expect(popup.result).toBeNull();
        expect(onClosing).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledWith(popup);
        expect(document.querySelectorAll('dialog')).toHaveLength(0);
        expect(Popup.util.popups).toEqual([]);
        expect(diagnostic).not.toHaveBeenCalled();
    });

    test.each(['negative', 'escape'])('cancelling the force-close confirmation by %s retains the original and permits a later retry', async cancellation => {
        const { Popup, POPUP_TYPE, document, nextFrame } = runtime();
        const onClosing = jest.fn(() => true);
        const popup = new Popup('Blocking', POPUP_TYPE.INPUT, 'keep', { allowEscapeClose: false, onClosing });
        const shown = popup.show();
        escapeAt(popup, 10_000); escapeAt(popup, 10_100); await nextFrame();
        const confirmation = Popup.util.popups.at(-1);
        if (cancellation === 'negative') await confirmation.completeNegative();
        else { escape(confirmation); await settle(); }
        expect(popup.dlg.open).toBe(true);
        expect(popup.result).toBeUndefined();
        expect(document.activeElement).toBe(popup.mainInput);
        expect(onClosing).not.toHaveBeenCalled();
        escapeAt(popup, 20_000); escapeAt(popup, 20_100); await nextFrame();
        const retry = Popup.util.popups.at(-1);
        expect(retry).not.toBe(confirmation);
        await retry.completeAffirmative();
        expect(await shown).toBeNull();
        expect(onClosing).toHaveBeenCalledTimes(1);
    });

    test('an affirmative force-close still honors onClosing veto and keeps explicit completion usable', async () => {
        const { Popup, POPUP_TYPE, document, nextFrame } = runtime();
        const onClosing = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true), onClose = jest.fn();
        const popup = new Popup('Blocking', POPUP_TYPE.INPUT, 'keep', { allowEscapeClose: false, onClosing, onClose });
        const shown = popup.show();
        escapeAt(popup, 10_000); escapeAt(popup, 10_100); await nextFrame();
        await Popup.util.popups.at(-1).completeAffirmative();
        await settle();
        expect(popup.dlg.open).toBe(true);
        expect(popup.result).toBeUndefined();
        expect(popup.value).toBeUndefined();
        expect(document.activeElement).toBe(popup.mainInput);
        expect(onClose).not.toHaveBeenCalled();
        popup.dlg.close();
        expect(popup.dlg.open).toBe(true);
        await popup.completeAffirmative();
        expect(await shown).toBe('keep');
        expect(onClosing).toHaveBeenCalledTimes(2);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test.each(['before frame', 'while confirming'])('ordinary completion %s removes pending confirmation without replacing onClose', async timing => {
        const { Popup, POPUP_TYPE, document, frames, nextFrame, diagnostic } = runtime();
        const onClose = jest.fn();
        const popup = new Popup('Blocking', POPUP_TYPE.INPUT, 'done', { allowEscapeClose: false, onClose });
        const shown = popup.show();
        escapeAt(popup, 10_000); escapeAt(popup, 10_100);
        if (timing === 'while confirming') await nextFrame();
        else expect(frames).toHaveLength(1);
        await popup.completeAffirmative();
        expect(await shown).toBe('done');
        await nextFrame();
        expect(popup.result).toBe(1);
        expect(popup.onClose).toBe(onClose);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledWith(popup);
        expect(document.querySelectorAll('dialog')).toHaveLength(0);
        expect(Popup.util.popups).toEqual([]);
        expect(diagnostic).not.toHaveBeenCalled();
    });

    test('a vetoed Escape leaves the input interactive for the next affirmative completion', async () => {
        const { Popup, POPUP_TYPE } = runtime();
        const onClosing = jest.fn(popup => popup.result !== null);
        const popup = new Popup('Edit', POPUP_TYPE.INPUT, 'preserved', { onClosing });
        const shown = popup.show();
        escape(popup);
        await settle();
        expect(popup.dlg.open).toBe(true);
        expect(popup.result).toBeUndefined();
        expect(enter(popup.mainInput).defaultPrevented).toBe(true);
        expect(await shown).toBe('preserved');
        expect(onClosing).toHaveBeenCalledTimes(2);
    });

    test('rejects CROP before opening a modal when browser crop controls are not bundled', () => {
        const { Popup, POPUP_TYPE, unsupported } = runtime();
        expect(() => new Popup('Crop', POPUP_TYPE.CROP)).toThrow('Unsupported: Popup.CROP');
        expect(unsupported).toHaveBeenCalledWith('Popup.CROP (Cropper is not bundled)');
        expect(Popup.util.popups).toEqual([]);
    });
});
