import fs from 'node:fs';
import path from 'node:path';
import type { UserDirectoryList } from '../users.js';

const SECRETS_FILE = 'secrets.json';
const CUSTOM_PROVIDER_KEY = 'api_key_custom';

type StoredSecret = { active?: boolean; value?: unknown };

/** Reads the active custom-provider key without loading the config-dependent secrets endpoint module. */
export function readCustomProviderKey(directories: UserDirectoryList): string {
    const filePath = path.join(directories.root, SECRETS_FILE);
    if (!fs.existsSync(filePath)) return '';
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const entries = (parsed as Record<string, unknown>)[CUSTOM_PROVIDER_KEY];
    if (!Array.isArray(entries)) return '';
    const active = entries.find((entry): entry is StoredSecret => Boolean(entry && typeof entry === 'object' && (entry as StoredSecret).active));
    return typeof active?.value === 'string' ? active.value : '';
}
