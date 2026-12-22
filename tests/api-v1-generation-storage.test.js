import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { durableJson, syncDirectory } from '../dist/src/headless/generation-journal.js';

let root;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const usePlatform = value => Object.defineProperty(process, 'platform', { ...platform, value });
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-storage-sync-')); });
afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
});

describe('platform-specific generation storage synchronization', () => {
    test('Windows validates directories without opening unsupported sync handles', () => {
        usePlatform('win32');
        const open = jest.spyOn(fs, 'openSync');
        const sync = jest.spyOn(fs, 'fsyncSync');
        expect(() => syncDirectory(root)).not.toThrow();
        expect(open).not.toHaveBeenCalled();
        expect(sync).not.toHaveBeenCalled();
        expect(() => syncDirectory(path.join(root, 'missing'))).toThrow();
        const file = path.join(root, 'file');
        fs.writeFileSync(file, 'not a directory');
        expect(() => syncDirectory(file)).toThrow();
    });

    test('Windows still synchronizes files and fails closed on file sync errors', () => {
        usePlatform('win32');
        const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            expect(fs.fstatSync(fd).isFile()).toBe(true);
            throw Object.assign(new Error('injected file sync failure'), { code: 'EIO' });
        });
        const file = path.join(root, 'record.json');
        fs.writeFileSync(file, '{"prior":true}');
        expect(() => durableJson(file, { next: true })).toThrow('storage');
        expect(sync).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ prior: true });
    });

    test('POSIX directory sync failures propagate and close the descriptor', () => {
        usePlatform('linux');
        const failure = Object.assign(new Error('injected directory sync failure'), { code: 'EIO' });
        const open = jest.spyOn(fs, 'openSync').mockReturnValue(123);
        const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw failure; });
        const close = jest.spyOn(fs, 'closeSync').mockImplementation(() => {});
        expect(() => syncDirectory(root)).toThrow(failure);
        expect(open).toHaveBeenCalledWith(root, 'r');
        expect(sync).toHaveBeenCalledWith(123);
        expect(close).toHaveBeenCalledWith(123);
    });

    test('atomic JSON writes succeed on the host filesystem', () => {
        const file = path.join(root, 'journal', 'record.json');
        durableJson(file, { seq: 1 });
        durableJson(file, { seq: 2 });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ seq: 2 });
    });
});
