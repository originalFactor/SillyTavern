import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '@jest/globals';

const declarationRoot = fileURLToPath(new URL('../data/default-user/extensions/JS-Slash-Runner/@types/', import.meta.url));
const fixture = fileURLToPath(new URL('./tavern-helper-variable-types.fixture.ts', import.meta.url));

function declarationFiles(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory() ? declarationFiles(file) : entry.name.endsWith('.d.ts') ? [file] : [];
    });
}

describe('Tavern Helper API declarations', () => {
    test('preserve default variable scopes, async updater returns, and resource filters', () => {
        const program = ts.createProgram(
            [...declarationFiles(declarationRoot), fixture],
            {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.ESNext,
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
                strict: true,
                skipLibCheck: true,
                noEmit: true,
            },
        );
        const diagnostics = ts.getPreEmitDiagnostics(program);
        expect(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
    });
});
