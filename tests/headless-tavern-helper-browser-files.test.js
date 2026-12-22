import { parseHTML } from 'linkedom';
import { describe, expect, jest, test } from '@jest/globals';
import { installBrowserFiles } from '../dist/src/headless/extension-runtime/browser-files.js';

function fixture(options = {}) {
    const { window } = parseHTML('<html><body></body></html>');
    window.parent = window;
    window.Response = Response;
    window.Request = Request;
    window.atob = atob;
    const request = jest.fn(async () => { throw Error('Unexpected file request'); });
    const emitFileDeleted = jest.fn(async () => {});
    const emitMediaDeleted = jest.fn(async () => {});
    const api = installBrowserFiles(window, { dataEnabled: true, writeEnabled: true, request, emitFileDeleted, emitMediaDeleted, ...options });
    const post = (route, body, init = {}) => api.fetch(route, { method: 'POST', body: JSON.stringify(body), ...init });
    return { window, api, request, post, emitFileDeleted, emitMediaDeleted };
}
const document = bytes => ({ fileName: 'source.bin', mimeType: 'application/octet-stream', byteLength: bytes.length, dataBase64: bytes.toString('base64') });

describe('source browser Tavern file protocol', () => {
    test('uploads source attachment bytes and emits deletion only after a successful native receipt', async () => {
        const f = fixture(); f.request.mockResolvedValueOnce('源文件.txt').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        expect(await f.api.uploadFileAttachment('源文件.txt', '5Y6f5paH')).toBe('/users/files/源文件.txt');
        expect(f.request).toHaveBeenNthCalledWith(1, 'files.upload', { name: '源文件.txt', data: '5Y6f5paH' });
        expect(await f.api.deleteFileFromServer('/users/files/源文件.txt')).toBe(true);
        expect(f.emitFileDeleted).toHaveBeenCalledTimes(1); expect(f.emitFileDeleted).toHaveBeenCalledWith('/users/files/源文件.txt');
        expect(await f.api.deleteFileFromServer('/user/files/源文件.txt', true)).toBe(false);
        expect(f.emitFileDeleted).toHaveBeenCalledTimes(1); expect(f.request).toHaveBeenCalledTimes(3);
    });
    test('retains source missing-file silence, explicit errors and event failure after deletion without retry', async () => {
        const f = fixture(), previousToastr = f.window.toastr, error = jest.fn(); f.window.toastr = { error };
        const log = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            f.request.mockResolvedValue(false);
            expect(await f.api.deleteFileFromServer('/user/files/missing.txt', true)).toBe(false); expect(error).not.toHaveBeenCalled();
            expect(await f.api.deleteFileFromServer('/user/files/missing.txt')).toBe(false);
            expect(error).toHaveBeenCalledWith(expect.stringContaining('File not found'), 'Could not delete file');
            f.request.mockResolvedValue(true); f.emitFileDeleted.mockRejectedValue(Error('Listener failed after deletion'));
            expect(await f.api.deleteFileFromServer('/user/files/deleted.txt')).toBe(false);
            expect(error).toHaveBeenCalledWith('Error: Listener failed after deletion', 'Could not delete file');
            f.request.mockRejectedValue(Error('Uncertain upload; inspect'));
            expect(await f.api.uploadFileAttachment('uncertain.txt', '')).toBeUndefined();
            expect(error).toHaveBeenCalledWith('Error: Uncertain upload; inspect', 'Could not upload file');
            expect(f.request).toHaveBeenCalledTimes(4); expect(f.emitFileDeleted).toHaveBeenCalledTimes(1);
        } finally { f.window.toastr = previousToastr; log.mockRestore(); }
    });
    test('requires independent file approval for attachment mutations without dispatching', async () => {
        const f = fixture({ writeEnabled: false }), previousToastr = f.window.toastr, error = jest.fn(); f.window.toastr = { error };
        const log = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            expect(await f.api.uploadFileAttachment('denied.txt', '')).toBeUndefined();
            expect(await f.api.deleteFileFromServer('/user/files/denied.txt')).toBe(false);
            expect(error).toHaveBeenCalledTimes(2); expect(f.request).not.toHaveBeenCalled(); expect(f.emitFileDeleted).not.toHaveBeenCalled();
        } finally { f.window.toastr = previousToastr; log.mockRestore(); }
    });
    test.each(['upload', 'delete', 'event'])('fences retired attachment %s without a late event, toast or success', async mode => {
        const f = fixture(), previousToastr = f.window.toastr, error = jest.fn(); f.window.toastr = { error }; let finish;
        const log = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            if (mode === 'event') { f.request.mockResolvedValue(true); f.emitFileDeleted.mockImplementation(() => new Promise(resolve => { finish = resolve; })); }
            else f.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            const pending = mode === 'upload' ? f.api.uploadFileAttachment('late.txt', '') : f.api.deleteFileFromServer('/user/files/late.txt');
            for (let index = 0; index < 12 && !finish; index++) await Promise.resolve();
            f.window.dispatchEvent(new f.window.Event('pagehide')); finish(mode === 'upload' ? 'late.txt' : true);
            await expect(pending).rejects.toThrow('Do not replay');
            expect(f.request).toHaveBeenCalledTimes(1); expect(error).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled();
            expect(f.emitFileDeleted).toHaveBeenCalledTimes(mode === 'event' ? 1 : 0);
        } finally { f.window.toastr = previousToastr; log.mockRestore(); }
    });
    test.each([Buffer.alloc(0), Buffer.from([0, 128, 255, 1]), Buffer.from('原文\n<script>literal</script>')])('returns cloneable native Responses with the exact file bytes %p', async bytes => {
        const f = fixture(); f.request.mockResolvedValue(document(bytes));
        const response = await f.api.fetch('/user/files/source.bin', { cache: 'no-store' });
        expect(response).toBeInstanceOf(Response);
        expect(response.ok).toBe(true);
        expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
        expect(Buffer.from(await response.clone().arrayBuffer())).toEqual(bytes);
        expect(await response.text()).toBe(bytes.toString('utf8'));
        expect(response.bodyUsed).toBe(true);
    });
    test('preserves missing-file HTTP semantics instead of manufacturing an empty successful body', async () => {
        const f = fixture(); f.request.mockResolvedValue(null);
        const response = await f.api.fetch('/user/files/missing.txt');
        expect(response.status).toBe(404); expect(response.ok).toBe(false);
        expect(await response.text()).toContain('not found');
    });
    test('supports source upload JSON and source deletion true/false through actual HTTP Response shapes', async () => {
        const f = fixture(); f.request.mockResolvedValueOnce('源文件.txt').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const response = await f.post('/api/files/upload', { name: '源文件.txt', data: '5Y6f5paH' });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ path: '/users/files/源文件.txt' });
        expect(f.request).toHaveBeenNthCalledWith(1, 'files.upload', { name: '源文件.txt', data: '5Y6f5paH' });
        const removed = await f.post('/api/files/delete', { path: '/users/files/源文件.txt' });
        expect(removed.ok).toBe(true);
        const missing = await f.post('/api/files/delete', { path: '/users/files/源文件.txt' });
        expect(missing.status).toBe(404);
        expect(f.request).toHaveBeenNthCalledWith(2, 'files.delete', { name: '源文件.txt' });
    });
    test('keeps public JSON headers credential-free and honors omitContentType', () => {
        const f = fixture();
        expect(f.api.getRequestHeaders()).toEqual({ 'Content-Type': 'application/json' });
        expect(f.api.getRequestHeaders({ omitContentType: true })).toEqual({});
    });
    test.each([{ dataEnabled: false }, { writeEnabled: false }])('does not infer file mutation approval from browser networking or account reads: %j', async options => {
        const f = fixture(options);
        await expect(f.post('/api/files/upload', { name: 'do-not-write.txt', data: '' })).rejects.toThrow('approval');
        await expect(f.post('/api/files/delete', { path: '/users/files/do-not-delete.txt' })).rejects.toThrow('approval');
        expect(f.request).not.toHaveBeenCalled();
    });
    test('account-data approval permits reads without enabling file mutations', async () => {
        const f = fixture({ writeEnabled: false }); f.request.mockResolvedValue(document(Buffer.from('Readonly')));
        expect(await (await f.api.fetch('/user/files/source.bin')).text()).toBe('Readonly');
        await expect(f.post('/api/files/upload', { name: 'denied.txt', data: '' })).rejects.toThrow('independent files approval');
    });
    test('neither exposes an account file nor public headers without account-data approval', async () => {
        const f = fixture({ dataEnabled: false });
        await expect(f.api.fetch('/user/files/private.txt')).rejects.toThrow('account-data approval');
        expect(() => f.api.getRequestHeaders()).toThrow('account-data approval');
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze'])('retires %s before a delayed file body or mutation receipt can publish', async event => {
        const f = fixture(); let finish;
        f.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.api.fetch('/user/files/source.bin');
        f.window.dispatchEvent(new f.window.Event(event)); finish(document(Buffer.from('Late')));
        await expect(pending).rejects.toThrow('stopped or replaced');
        await expect(f.post('/api/files/upload', { name: 'late.txt', data: '' })).rejects.toThrow('stopped or replaced');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test('does not return a successful late upload receipt after owner retirement', async () => {
        const f = fixture(); let finish;
        f.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.post('/api/files/upload', { name: 'owned.txt', data: '' });
        f.window.dispatchEvent(new f.window.Event('pagehide')); finish('owned.txt');
        await expect(pending).rejects.toThrow('Do not replay');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test('does not consume foreign network URLs as account file grants', () => {
        const f = fixture();
        for (const url of ['https://foreign.invalid/user/files/private.txt', 'data:text/plain,x', 'blob:owned', '/api/secrets']) expect(f.api.fetch(url)).toBeUndefined();
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each([
        ['/api/files/upload', { name: 'a.txt', data: '', extra: true }],
        ['/api/files/upload', { name: 'a.txt', data: null }],
        ['/api/files/delete', { path: '/users/files/a.txt', extra: true }],
        ['/api/files/delete', { path: '/settings.json' }],
    ])('rejects malformed source mutation arguments at %s', async (route, args) => {
        const f = fixture(); await expect(f.post(route, args)).rejects.toThrow();
        expect(f.request).not.toHaveBeenCalled();
    });
    test('rejects the wrong HTTP verb before dispatching a read or write', async () => {
        const f = fixture();
        await expect(f.api.fetch('/api/files/upload')).rejects.toThrow('POST');
        await expect(f.api.fetch('/user/files/a.txt', { method: 'DELETE' })).rejects.toThrow('GET');
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each([
        { dataBase64: '!!!=' }, { byteLength: 2 }, { byteLength: 4 * 1024 * 1024 + 1 }, { dataBase64: 'eA=' },
    ])('rejects corrupt file payloads without returning truncated data: %j', async invalid => {
        const f = fixture(); f.request.mockResolvedValue({ ...document(Buffer.from('x')), ...invalid });
        await expect(f.api.fetch('/user/files/source.bin')).rejects.toThrow();
    });
    test('decodes the full permitted 4 MiB file without slicing it', async () => {
        const f = fixture(), bytes = Buffer.alloc(4 * 1024 * 1024, 0xff);
        f.request.mockResolvedValue(document(bytes));
        expect(Buffer.from(await (await f.api.fetch('/user/files/source.bin')).arrayBuffer()).equals(bytes)).toBe(true);
    });
    test('does not retry an uncertain mutation', async () => {
        const f = fixture(); f.request.mockRejectedValue(Error('Uncertain publication; inspect saved files'));
        await expect(f.post('/api/files/upload', { name: 'uncertain.txt', data: '' })).rejects.toThrow('Uncertain publication');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test('intercepts legacy media uploads with exact native args and dot-safe filenames', async () => {
        const f = fixture();
        f.request.mockResolvedValue('/user/images/album/source_image.png');
        const response = await f.post('/api/images/upload', { image: 'AQIDBA==', format: 'png', ch_name: 'album', filename: 'source_image' });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ path: '/user/images/album/source_image.png' });
        expect(f.request).toHaveBeenCalledWith('media.upload', { dataBase64: 'AQIDBA==', format: 'png', subFolder: 'album', fileName: 'source_image' });
        f.request.mockResolvedValue('/user/images/album/prefix_name.png');
        await expect(f.api.saveBase64AsFile('AQIDBA==', 'album', 'prefix.name', 'png')).resolves.toBe('/user/images/album/prefix_name.png');
        expect(f.request).toHaveBeenLastCalledWith('media.upload', { dataBase64: 'AQIDBA==', format: 'png', subFolder: 'album', fileName: 'prefix_name' });
    });
    test.each([{ dataEnabled: false }, { writeEnabled: false }])('requires independent media upload approval: %j', async options => {
        const f = fixture(options);
        await expect(f.post('/api/images/upload', { image: 'AQIDBA==', format: 'png', ch_name: 'album', filename: 'photo' })).rejects.toThrow('approval');
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze'])('does not publish a delayed media upload after %s retirement', async event => {
        const f = fixture(); let finish;
        f.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.post('/api/images/upload', { image: 'AQIDBA==', format: 'png', ch_name: 'album', filename: 'late' });
        f.window.dispatchEvent(new f.window.Event(event)); finish('/user/images/album/late.png');
        await expect(pending).rejects.toThrow('Do not replay');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test('deletes owned media through a native receipt and emits only the original image URL', async () => {
        const f = fixture(), url = '/user/images/角色/图%20片.png';
        f.request.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        expect(await f.api.deleteMediaFromServer(url)).toBe(true);
        expect(f.request).toHaveBeenNthCalledWith(1, 'media.delete', { url });
        expect(f.emitMediaDeleted).toHaveBeenCalledTimes(1);
        expect(f.emitMediaDeleted).toHaveBeenCalledWith(url);
        expect(await f.api.deleteMediaFromServer(url, true)).toBe(false);
        expect(f.request).toHaveBeenCalledTimes(2);
        expect(f.emitMediaDeleted).toHaveBeenCalledTimes(1);
        expect(f.emitFileDeleted).not.toHaveBeenCalled();
    });
    test('preserves media missing silence, explicit failure and awaited event failure without replay', async () => {
        const f = fixture(), previousToastr = f.window.toastr, error = jest.fn(); f.window.toastr = { error };
        const log = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            f.request.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce(Error('Unknown deletion; inspect'));
            expect(await f.api.deleteMediaFromServer('/user/images/missing.png', true)).toBe(false);
            expect(error).not.toHaveBeenCalled();
            expect(await f.api.deleteMediaFromServer('/user/images/missing.png')).toBe(false);
            expect(error).toHaveBeenLastCalledWith(expect.stringContaining('File not found'), 'Could not delete image');
            f.emitMediaDeleted.mockRejectedValue(Error('Media listener failed'));
            expect(await f.api.deleteMediaFromServer('/user/images/deleted.png', true)).toBe(false);
            expect(error).toHaveBeenLastCalledWith('Error: Media listener failed', 'Could not delete image');
            expect(await f.api.deleteMediaFromServer('/user/images/uncertain.png', true)).toBe(false);
            expect(error).toHaveBeenLastCalledWith('Error: Unknown deletion; inspect', 'Could not delete image');
            expect(f.request).toHaveBeenCalledTimes(4); expect(f.emitMediaDeleted).toHaveBeenCalledTimes(1);
        } finally { f.window.toastr = previousToastr; log.mockRestore(); }
    });
    test.each([{ dataEnabled: false }, { writeEnabled: false }])('rejects media deletion without approval before dispatch: %j', async options => {
        const f = fixture(options);
        await expect(f.post('/api/images/delete', { path: '/user/images/private.png' })).rejects.toThrow('approval');
        expect(f.request).not.toHaveBeenCalled(); expect(f.emitMediaDeleted).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze'])('fences %s during media deletion and media event delivery', async event => {
        for (const phase of ['receipt', 'event']) {
            const f = fixture(), previousToastr = f.window.toastr, error = jest.fn(); f.window.toastr = { error }; let finish;
            const log = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
            try {
                if (phase === 'event') { f.request.mockResolvedValue(true); f.emitMediaDeleted.mockImplementation(() => new Promise(resolve => { finish = resolve; })); }
                else f.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
                const pending = f.api.deleteMediaFromServer('/user/images/late.png');
                for (let index = 0; index < 12 && !finish; index++) await Promise.resolve();
                f.window.dispatchEvent(new f.window.Event(event)); finish(true);
                await expect(pending).rejects.toThrow('Do not replay');
                expect(f.request).toHaveBeenCalledTimes(1); expect(error).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled();
                expect(f.emitMediaDeleted).toHaveBeenCalledTimes(phase === 'event' ? 1 : 0);
            } finally { f.window.toastr = previousToastr; log.mockRestore(); }
        }
    });
    test.each([{}, { path: '/user/files/foreign.png' }, { path: 'https://remote.invalid/user/images/foreign.png' }, { path: '/user/images/a.png', extra: true }])('rejects malformed source media delete input: %j', async args => {
        const f = fixture(); await expect(f.post('/api/images/delete', args)).rejects.toThrow(); expect(f.request).not.toHaveBeenCalled();
    });
    test('requires POST, preserves raw protocol Responses and rejects invalid media receipts', async () => {
        const f = fixture();
        await expect(f.api.fetch('/api/images/delete')).rejects.toThrow('POST');
        f.request.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce('true');
        expect((await f.post('/api/images/delete', { path: 'user/images/a.png' })).status).toBe(200);
        expect((await f.post('/api/images/delete', { path: 'user/images/a.png' })).status).toBe(404);
        await expect(f.post('/api/images/delete', { path: 'user/images/a.png' })).rejects.toThrow('Invalid source file deletion receipt');
        expect(f.emitMediaDeleted).not.toHaveBeenCalled();
        expect(f.request).toHaveBeenCalledTimes(3);
    });
    test('intercepts a source Request without networking and preserves its deletion URL', async () => {
        const f = fixture(), url = 'user/images/character/image%20one.png';
        f.request.mockResolvedValue(true);
        const request = new Request('https://extension.invalid/api/images/delete', { method: 'POST', body: JSON.stringify({ path: url }) });
        const response = await f.api.fetch(request);
        expect(response.ok).toBe(true);
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(f.request).toHaveBeenCalledWith('media.delete', { url });
        expect(f.api.fetch('https://foreign.invalid/api/images/delete', { method: 'POST', body: JSON.stringify({ path: url }) })).toBeUndefined();
        expect(f.emitMediaDeleted).not.toHaveBeenCalled();
    });
    test('awaits media deletion listeners without treating their return values as deletion receipts', async () => {
        const f = fixture(); let finish, settled = false;
        f.request.mockResolvedValue(true);
        f.emitMediaDeleted.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.api.deleteMediaFromServer('/user/images/deleted.png').then(value => { settled = true; return value; });
        for (let index = 0; index < 12 && !finish; index++) await Promise.resolve();
        expect(finish).toEqual(expect.any(Function)); expect(settled).toBe(false);
        finish(false);
        expect(await pending).toBe(true);
        expect(f.request).toHaveBeenCalledTimes(1);
    });
});
