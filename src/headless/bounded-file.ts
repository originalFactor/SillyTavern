import fs from 'node:fs';
import { ApiError } from './contract.js';

/** Bound allocation and reject links, non-regular files, partial reads and replacement races. */
export function readBoundedFile(file: string, max: number, storage: () => never, optional = false): Buffer | undefined {
    let fd: number | undefined;
    try {
        const entry = fs.lstatSync(file, { bigint: true });
        if (!entry.isFile() || entry.isSymbolicLink() || entry.size > BigInt(max)) storage();
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.size > BigInt(max)) storage();
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let count = 0;
        while (count < bytes.length) {
            const n = fs.readSync(fd, bytes, count, bytes.length - count, null);
            if (!n) break;
            count += n;
        }
        const after = fs.fstatSync(fd, { bigint: true }), current = fs.lstatSync(file, { bigint: true });
        if (count !== Number(before.size) || current.isSymbolicLink() || !current.isFile()
            || (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some(key => entry[key] !== before[key] || before[key] !== after[key] || after[key] !== current[key])) storage();
        return bytes.subarray(0, count);
    } catch (error) {
        if (optional && fd === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        if (error instanceof ApiError) throw error;
        return storage();
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}
