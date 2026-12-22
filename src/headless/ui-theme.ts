import { ApiError } from './contract.js';

const colors = {
    main_text_color: 'Body', italics_text_color: 'Em', underline_text_color: 'Underline', quote_text_color: 'Quote',
    blur_tint_color: 'BlurTint', chat_tint_color: 'ChatTint', user_mes_blur_tint_color: 'UserMesBlurTint',
    bot_mes_blur_tint_color: 'BotMesBlurTint', shadow_color: 'Shadow', border_color: 'Border',
};
const sizes = {
    blur_strength: ['blurStrength', 0, 30], shadow_width: ['shadowWidth', 0, 5],
    font_scale: ['fontScale', 0.5, 1.5], chat_width: ['sheldWidth', 25, 100],
} as const;
const flags = {
    fast_ui_mode: 'no-blur', noShadows: 'noShadows', timer_enabled: '!no-timer', timestamps_enabled: '!no-timestamps',
    timestamp_model_icon: '!no-modelIcons', message_token_count_enabled: '!no-tokenCount', mesIDDisplay_enabled: '!no-mesIDDisplay',
    hideChatAvatars_enabled: 'hideChatAvatars', expand_message_actions: 'expandMessageActions', enableZenSliders: 'enableZenSliders',
    enableLabMode: 'enableLabMode', hotswap_enabled: '!no-hotswap', reduced_motion: 'reduced-motion', show_swipe_num_all_messages: 'swipeAllMessages',
};
const switches = [...Object.keys(flags), 'waifuMode', 'bogus_folders', 'zoomed_avatar_magnification', 'compact_input_area', 'click_to_edit'];
const choices: Record<string, readonly (number | string)[]> = {
    avatar_style: [0, 1, 2, 3], chat_display: [0, 1, 2], media_display: ['list', 'gallery'],
    toastr_position: ['toast-top-left', 'toast-top-center', 'toast-top-right', 'toast-bottom-left', 'toast-bottom-center', 'toast-bottom-right'],
};
const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d+|1\.0+)\s*)?\)$/i;
function color(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 96) return false;
    if (/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value)) return true;
    const channels = rgb.exec(value);
    return !!channels && channels.slice(1, 4).every(component => Number(component) <= 255);
}
function inRange(value: unknown, min: number, max: number): value is number {
    return typeof value === 'number' && value >= min && value <= max;
}

/** Only source theme preferences, never a settings merge or executable style text. */
export function themePatch(theme: Record<string, unknown> & { name: string }) {
    const patch: Record<string, string | boolean | number> = { theme: theme.name };
    const invalid = (key: string): never => { throw new ApiError(422, 'storage', 'Invalid theme preference: ' + key); };
    for (const key of Object.keys(colors)) {
        const value = theme[key];
        if (value !== undefined) patch[key] = color(value) ? value : invalid(key);
    }
    for (const [key, [, min, max]] of Object.entries(sizes)) {
        const value = key === 'chat_width' && theme[key] === 0 ? 50 : theme[key];
        if (value !== undefined) patch[key] = inRange(value, min, max) ? value : invalid(key);
    }
    for (const key of switches) {
        const value = theme[key];
        // Two legacy switches are empty strings in the shipped Dark Lite theme.
        if (value === '' && (key === 'enableZenSliders' || key === 'enableLabMode')) patch[key] = false;
        else if (value !== undefined) patch[key] = typeof value === 'boolean' ? value : invalid(key);
    }
    for (const [key, allowed] of Object.entries(choices)) {
        const value = theme[key];
        if (value !== undefined) patch[key] = (typeof value === 'string' || typeof value === 'number') && allowed.includes(value) ? value : invalid(key);
    }
    if (theme.custom_css !== undefined) {
        if (theme.custom_css !== '') throw new ApiError(422, 'unsupported', 'Theme selection cannot install custom CSS.');
        patch.custom_css = '';
    }
    return patch;
}

/** Old settings may include arbitrary CSS. Project only validated values for fixed frame targets. */
export function frameTheme(power: Record<string, unknown>) {
    const variables: Record<string, string> = {}, classes: Record<string, boolean> = {};
    for (const [key, target] of Object.entries(colors)) {
        const value = power[key];
        if (!color(value)) continue;
        variables['--SmartTheme' + target + 'Color'] = value;
        if (key === 'main_text_color') {
            const channels = rgb.exec(value);
            if (channels) for (const [index, channel] of ['R', 'G', 'B', 'A'].entries()) variables['--SmartThemeCheckboxBgColor' + channel] = channels[index + 1] ?? '1';
        }
    }
    for (const [key, [target, min, max]] of Object.entries(sizes)) {
        const value = power[key];
        if (inRange(value, min, max)) variables['--' + target] = String(value) + (key === 'chat_width' ? 'vw' : '');
    }
    for (const [key, name] of Object.entries(flags)) {
        const value = power[key];
        if (typeof value !== 'boolean') continue;
        if (name.startsWith('!')) classes[name.slice(1)] = !value;
        else classes[name] = value;
    }
    if (typeof power.avatar_style === 'number' && choices.avatar_style.includes(power.avatar_style)) {
        classes['big-avatars'] = power.avatar_style === 1;
        classes['square-avatars'] = power.avatar_style === 2;
        classes['rounded-avatars'] = power.avatar_style === 3;
    }
    return { properties: variables, classes, compact: power.compact_input_area === true };
}
