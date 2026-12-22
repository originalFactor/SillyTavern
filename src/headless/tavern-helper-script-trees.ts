import crypto from 'node:crypto';
import { z } from 'zod';

// JS-Slash-Runner src/type/scripts.ts: object parsing strips undeclared fields.
const ScriptButton = z.object({ name: z.coerce.string(), visible: z.boolean() });
const Script = z.object({
    type: z.literal('script').default('script'),
    enabled: z.boolean().default(false),
    name: z.coerce.string().default(''),
    id: z.coerce.string().default(() => crypto.randomUUID()),
    content: z.coerce.string().default(''),
    info: z.coerce.string().default(''),
    button: z.object({ enabled: z.boolean().default(true), buttons: z.array(ScriptButton).default([]) }).prefault({}),
    data: z.record(z.string(), z.any()).default({}).catch({}),
    export_with: z.object({ data: z.boolean().prefault(true).catch(true), button: z.boolean().prefault(true).catch(true) }).prefault({}),
});

export function parseNativeScriptTrees(value: unknown, quoteColor: string) {
    const Folder = z.object({
        type: z.literal('folder').default('folder'),
        enabled: z.boolean().default(false),
        name: z.coerce.string().default(''),
        id: z.coerce.string().default(() => crypto.randomUUID()),
        icon: z.string().default('fa-solid fa-folder'),
        color: z.string().default(quoteColor),
        scripts: z.array(Script).default([]),
    });
    return z.array(z.discriminatedUnion('type', [Script, Folder])).parse(value);
}
