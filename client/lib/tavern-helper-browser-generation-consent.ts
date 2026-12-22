import type { ApiRequestInit } from './api';
import { browserExecutionIdentity, type BrowserExecutionOwner } from './tavern-helper-browser';
import { pendingKey, type PendingGeneration } from './workspace';

type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
type Callback = { invocationId: string; callbackId: string; macroEpoch: number };
type Proposal = {
  invocationId: string; callbackId: string; approvalToken: string; clientRequestId: string; requestId: string;
  type: 'normal' | 'regenerate' | 'continue' | 'swipe' | 'impersonate'; text: string;
  target: { kind: 'character' | 'group'; id: string; chatId: string };
  speaker?: { id: string; name: string; avatar: string; revision: string };
  expiresAt: number; transcriptRevision: string;
};
export type BrowserGenerationConsentPrompt = Omit<Proposal, 'approvalToken'> & { submitting: boolean };
export type BrowserGenerationConsentReceipt = {
  state: 'authorized' | 'cancelled'; invocationId: string; callbackId: string; requestId: string; clientRequestId: string;
};
type Entry = {
  callback: Callback; proposal?: Proposal; phase: 'preparing' | 'ready' | 'confirming' | 'deciding' | 'settled';
  timer?: ReturnType<typeof setTimeout>; cancelled?: boolean;
};
export type BrowserGenerationConsentCoordinator = {
  /** Call only with the actual trusted parent's backend generation.poll result. Never with a realm message. */
  intercept(args: unknown, result: unknown): unknown;
  confirm(invocationId: string, callbackId: string): void;
  cancel(invocationId: string, callbackId: string): void;
  dispose(): void;
};
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keyOf = (invocationId: string, callbackId: string) => JSON.stringify([invocationId, callbackId]);
const invalid = () => Error('Invalid source generation consent response. The request was not approved or replayed.');

function validSpeaker(value: unknown): boolean {
  return object(value) && Object.keys(value).every(key => ['id', 'name', 'avatar', 'revision'].includes(key)) &&
    identifier(value.id) && !!value.id.trim() && !value.id.includes('..') && /^[\p{L}\p{N}\p{M}_\- .()]+$/u.test(value.id) &&
    new TextEncoder().encode(value.id).length <= 240 && value.avatar === `${value.id}.png` &&
    identifier(value.name) && !!value.name.trim() && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value.name) && hash(value.revision);
}

function proposalOf(value: unknown, callback: Callback, owner: BrowserExecutionOwner): Proposal {
  if (!object(value) || Object.keys(value).some(key => !['invocationId', 'callbackId', 'approvalToken', 'clientRequestId', 'requestId', 'type', 'text', 'target', 'speaker', 'expiresAt', 'transcriptRevision'].includes(key)) ||
    value.invocationId !== callback.invocationId || value.callbackId !== callback.callbackId || !hash(value.approvalToken) || !identifier(value.clientRequestId) || !identifier(value.requestId) ||
    !['normal', 'regenerate', 'continue', 'swipe', 'impersonate'].includes(String(value.type)) || typeof value.text !== 'string' ||
    !object(value.target) || Object.keys(value.target).some(key => !['kind', 'id', 'chatId'].includes(key)) || !identifier(value.target.id) || !identifier(value.target.chatId) ||
    value.target.kind !== (owner.selection.groupId ? 'group' : 'character') || value.target.id !== (owner.selection.groupId ?? owner.selection.characterId) || value.target.chatId !== owner.selection.chatId ||
    ('speaker' in value && (value.type !== 'normal' || value.target.kind !== 'character' || !validSpeaker(value.speaker))) ||
    !hash(value.transcriptRevision) || !Number.isSafeInteger(value.expiresAt) || Number(value.expiresAt) <= 0) throw invalid();
  return value as Proposal;
}

/** Independent parent authority: no operation here accepts guest approval credentials or guest decisions. */
export function createBrowserGenerationConsentCoordinator(options: {
  api: Api; owner: BrowserExecutionOwner; base: string; storage: Pick<Storage, 'setItem'>;
  active(): boolean; prompt(value: BrowserGenerationConsentPrompt | null): void;
  decided(receipt: BrowserGenerationConsentReceipt): void; failed(error: unknown): void;
}): BrowserGenerationConsentCoordinator {
  const entries = new Map<string, Entry>();
  const identity = browserExecutionIdentity(options.owner);
  let disposed = false, visible: Entry | undefined;
  const active = () => !disposed && options.active();
  const post = (action: string, body: object) => options.api<unknown>(`/tavern-helper/browser/generation/consent/${action}`, {
    method: 'POST', timeoutMs: 10_000, body: JSON.stringify({ ...identity, ...body }),
  });
  const show = () => {
    if (!active()) return;
    if (!visible) for (const entry of entries.values()) if (entry.phase === 'ready') { visible = entry; break; }
    if (!visible?.proposal) { options.prompt(null); return; }
    const { approvalToken: _token, ...proposal } = visible.proposal;
    options.prompt({ ...proposal, submitting: visible.phase !== 'ready' });
  };
  const finish = (entry: Entry) => {
    entry.phase = 'settled'; clearTimeout(entry.timer);
    if (visible === entry) { visible = undefined; show(); }
  };
  const failure = (entry: Entry, message: string) => {
    finish(entry); options.failed(Error(message));
  };
  const decide = async (entry: Entry, approve: boolean, recovery?: { key: string; pending: PendingGeneration }) => {
    const proposal = entry.proposal!;
    entry.phase = 'deciding'; clearTimeout(entry.timer);
    if (visible === entry) show();
    try {
      // Never use a realm abort signal or retry: the durable decision can outlive its reply.
      const value = await post('decide', { invocationId: proposal.invocationId, callbackId: proposal.callbackId, approvalToken: proposal.approvalToken, approve });
      if (!object(value) || Object.keys(value).some(key => !['state', 'invocationId', 'callbackId', 'requestId', 'clientRequestId'].includes(key)) ||
        !['authorized', 'cancelled'].includes(String(value.state)) || !approve && value.state !== 'cancelled' ||
        value.invocationId !== proposal.invocationId || value.callbackId !== proposal.callbackId || value.requestId !== proposal.requestId || value.clientRequestId !== proposal.clientRequestId) throw invalid();
      const receipt = value as BrowserGenerationConsentReceipt;
      if (recovery) {
        try { options.storage.setItem(recovery.key, JSON.stringify({ ...recovery.pending, requestId: receipt.requestId })); } catch { /* The caller key was already saved before the decision. */ }
      }
      finish(entry);
      if (active()) options.decided(receipt);
    } catch {
      failure(entry, recovery
        ? `Source generation consent outcome is unknown. Caller ID ${proposal.clientRequestId} is saved. Use Generation recovery; do not resubmit. No decision was retried.`
        : 'Source generation denial could not be confirmed. The realm must stop; no decision was retried.');
    }
  };
  const deny = (entry: Entry) => {
    entry.cancelled = true;
    if (!entry.proposal || !['ready', 'confirming'].includes(entry.phase)) return;
    void decide(entry, false);
  };
  const armExpiry = (entry: Entry) => {
    const remaining = entry.proposal!.expiresAt - Date.now();
    if (remaining <= 0) { deny(entry); return; }
    entry.timer = setTimeout(() => armExpiry(entry), Math.min(remaining, 2_147_483_647));
  };
  const prepare = async (entry: Entry) => {
    try {
      const raw = await post('prepare', { invocationId: entry.callback.invocationId, callbackId: entry.callback.callbackId });
      entry.proposal = proposalOf(raw, entry.callback, options.owner);
      entry.phase = 'ready';
      if (entry.cancelled || !active() || entry.proposal.expiresAt <= Date.now()) { deny(entry); return; }
      armExpiry(entry); if (!visible) show();
    } catch {
      failure(entry, 'Source generation consent could not be prepared or was not bound to this owner. No request was approved or retried.');
    }
  };
  return {
    intercept(args, result) {
      if (!object(result) || result.kind !== 'sourceConsent') {
        if (object(args) && identifier(args.invocationId) && object(result) && ['done', 'error', 'cancelled'].includes(String(result.state))) {
          for (const entry of entries.values()) if (entry.callback.invocationId === args.invocationId) deny(entry);
        }
        return result;
      }
      // Even an invalid callback must never be forwarded to the untrusted document.
      if (!active()) return { state: 'pending' };
      if (!object(args) || !identifier(args.invocationId) || result.state !== 'callback' || !identifier(result.callbackId) ||
        !Number.isSafeInteger(result.macroEpoch) || Number(result.macroEpoch) < 0 || Object.keys(result).some(key => !['state', 'kind', 'callbackId', 'macroEpoch'].includes(key))) {
        options.failed(invalid()); return { state: 'pending' };
      }
      const callback: Callback = { invocationId: args.invocationId, callbackId: result.callbackId, macroEpoch: Number(result.macroEpoch) };
      const key = keyOf(callback.invocationId, callback.callbackId), existing = entries.get(key);
      if (existing) {
        if (existing.callback.macroEpoch !== callback.macroEpoch) options.failed(invalid());
      } else {
        const entry: Entry = { callback, phase: 'preparing' };
        entries.set(key, entry); void prepare(entry);
      }
      return { state: 'pending' };
    },
    confirm(invocationId, callbackId) {
      const entry = entries.get(keyOf(invocationId, callbackId));
      if (!entry || entry !== visible || entry.phase !== 'ready') return;
      if (!active() || entry.proposal!.expiresAt <= Date.now()) { deny(entry); return; }
      entry.phase = 'confirming'; show();
      void (async () => {
        try {
          const account = await options.api<unknown>('/session', { timeoutMs: 5000 });
          if (entry.phase !== 'confirming') return;
          if (!active() || entry.proposal!.expiresAt <= Date.now()) { deny(entry); return; }
          if (!object(account) || !identifier(account.handle)) throw invalid();
          const proposal = entry.proposal!;
          const pending: PendingGeneration = { clientRequestId: proposal.clientRequestId, characterId: proposal.target.id, chatId: proposal.target.chatId, targetKind: proposal.target.kind };
          const key = pendingKey(options.base, account.handle, pending);
          // Approval is impossible unless account-scoped recovery was saved first. Never persist the token or source text.
          options.storage.setItem(key, JSON.stringify(pending));
          if (!active() || entry.proposal!.expiresAt <= Date.now()) { deny(entry); return; }
          await decide(entry, true, { key, pending });
        } catch {
          if (entry.phase !== 'confirming') return;
          deny(entry);
          options.failed(Error('Source generation confirmation failed before approval. No request was approved or replayed.'));
        }
      })();
    },
    cancel(invocationId, callbackId) {
      const entry = entries.get(keyOf(invocationId, callbackId));
      if (entry) deny(entry);
    },
    dispose() {
      if (disposed) return;
      disposed = true; options.prompt(null); visible = undefined;
      for (const entry of entries.values()) { clearTimeout(entry.timer); deny(entry); }
    },
  };
}
