import type { ApiRequestInit } from './api';
import type { TavernHelperRuntimeSelection } from './tavern-helper';

type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export type BrowserExecutionOwner = {
  admissionId: string; ownerId: string; executionId: string; planDigest: string; grantRevision: string;
  selection: TavernHelperRuntimeSelection; status: 'admitted' | 'running' | 'stopping' | 'unknown' | 'stopped'; leaseExpiresAt: number;
};
export type BrowserExecutionPlan = {
  bundleDigest: string; bridgeVersion: string; selection: TavernHelperRuntimeSelection;
  scripts: { scope: 'global' | 'preset' | 'character'; source: string; id: string; contentDigest: string }[];
  chat?: { revision: string; contentDigest: string };
};
export type BrowserExecutionGrant = { revision: string; plan: BrowserExecutionPlan | null; planDigest: string | null; capabilities: string[] };
export type BrowserExecutionInspection = {
  plan: BrowserExecutionPlan; planDigest: string; package: { extensionId: string; version: string };
  scripts: { scope: string; source: string; id: string; name: string; content: string; contentDigest: string }[];
  chatMessages: { index: number; name: string; isUser: boolean; isSystem?: boolean; html: string }[];
  grant: BrowserExecutionGrant; owner: BrowserExecutionOwner | null; availableCapabilities: string[]; requiredCapabilities: string[]; formattingPolicy: string;
};
export type BrowserExecutionAdmission = { executionAuthorized: boolean; owner: BrowserExecutionOwner; grant: BrowserExecutionGrant; document?: string };
export type BrowserExecutionIdentity = Pick<BrowserExecutionOwner, 'ownerId' | 'executionId' | 'grantRevision'>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const selection = (value: unknown): value is TavernHelperRuntimeSelection => {
  if (!object(value) || Object.keys(value).some(key => !['presetName', 'characterId', 'groupId', 'chatId', 'temporary'].includes(key)) ||
    !Object.entries(value).every(([key, item]) => key === 'temporary' ? item === true : typeof item === 'string' && item.length > 0 && item.length <= 512)) return false;
  const characterId = typeof value.characterId === 'string';
  const groupId = typeof value.groupId === 'string';
  const chatId = typeof value.chatId === 'string';
  if (value.temporary) return !characterId && !groupId && !chatId;
  return !(characterId && groupId) && (!chatId || characterId || groupId) && (!groupId || chatId);
};
function fail(): never { throw Error('The server returned an invalid browser execution response. Do not start or replay a realm.'); }
function plan(value: unknown): value is BrowserExecutionPlan {
  return object(value) && hash(value.bundleDigest) && typeof value.bridgeVersion === 'string' && value.bridgeVersion.length <= 128 && selection(value.selection) &&
    Array.isArray(value.scripts) && value.scripts.length <= 2048 && value.scripts.every(script => object(script) && ['global', 'preset', 'character'].includes(String(script.scope)) && typeof script.source === 'string' && typeof script.id === 'string' && hash(script.contentDigest)) &&
    (value.chat === undefined || object(value.chat) && !!value.selection.chatId && hash(value.chat.revision) && hash(value.chat.contentDigest));
}
export function assertBrowserExecutionOwner(value: unknown): BrowserExecutionOwner {
  if (!object(value) || typeof value.admissionId !== 'string' || !uuid(value.ownerId) || !uuid(value.executionId) || !hash(value.planDigest) || !hash(value.grantRevision) || !selection(value.selection) || !['admitted', 'running', 'stopping', 'unknown', 'stopped'].includes(String(value.status)) || !Number.isSafeInteger(value.leaseExpiresAt) || Number(value.leaseExpiresAt) < 0) fail();
  return value as BrowserExecutionOwner;
}
export function assertBrowserExecutionGrant(value: unknown): BrowserExecutionGrant {
  if (!object(value) || !hash(value.revision) || !(value.plan === null ? value.planDigest === null : plan(value.plan) && hash(value.planDigest)) || !Array.isArray(value.capabilities)) fail();
  const capabilities = new Set(value.capabilities);
  if (capabilities.size !== value.capabilities.length || !value.capabilities.every(item => typeof item === 'string' && ['dom', 'network', 'data', 'audio', 'files', 'downloads', 'generation', 'live-chat', 'persona-auto', 'send'].includes(item))) fail();
  if (!capabilities.has('data') && ['audio', 'files', 'persona-auto', 'generation', 'live-chat'].some(key => capabilities.has(key))) fail();
  if (capabilities.has('send') && !capabilities.has('generation')) fail();
  return value as BrowserExecutionGrant;
}
export function assertBrowserExecutionInspection(value: unknown): BrowserExecutionInspection {
  if (!object(value) || !plan(value.plan) || !hash(value.planDigest) || !object(value.package) || typeof value.package.extensionId !== 'string' || typeof value.package.version !== 'string' || !Array.isArray(value.scripts) || value.scripts.length !== value.plan.scripts.length || !value.scripts.every(script => object(script) && typeof script.scope === 'string' && typeof script.source === 'string' && typeof script.id === 'string' && typeof script.name === 'string' && typeof script.content === 'string' && hash(script.contentDigest)) || !Array.isArray(value.availableCapabilities) || !value.availableCapabilities.every(item => item === 'dom' || item === 'network' || item === 'data' || item === 'audio' || item === 'files' || item === 'downloads' || item === 'generation' || item === 'live-chat' || item === 'persona-auto' || item === 'send') || typeof value.formattingPolicy !== 'string') fail();
  const availableCapabilities = value.availableCapabilities;
  if (!Array.isArray(value.requiredCapabilities) || !value.requiredCapabilities.includes('dom') || !value.requiredCapabilities.includes('network') || new Set(value.requiredCapabilities).size !== value.requiredCapabilities.length || !value.requiredCapabilities.every(item => (item === 'dom' || item === 'network' || item === 'data') && availableCapabilities.includes(item))) fail();
  if (!Array.isArray(value.chatMessages) || value.chatMessages.length > 500 || !value.chatMessages.every(message => object(message) && Number.isSafeInteger(message.index) && Number(message.index) >= 0 && typeof message.name === 'string' && message.name.length <= 256 && typeof message.isUser === 'boolean' && (message.isSystem === undefined || typeof message.isSystem === 'boolean') && typeof message.html === 'string') || Boolean(value.plan.selection.chatId) !== Boolean(value.plan.chat) || !value.plan.chat && (value.plan.selection.temporary ? value.chatMessages.length !== 1 || value.chatMessages[0].isSystem !== true : value.chatMessages.length !== 0)) fail();
  assertBrowserExecutionGrant(value.grant);
  if (value.owner !== null) assertBrowserExecutionOwner(value.owner);
  return value as BrowserExecutionInspection;
}
export function assertBrowserExecutionAdmission(value: unknown): BrowserExecutionAdmission {
  if (!object(value) || typeof value.executionAuthorized !== 'boolean') fail();
  assertBrowserExecutionOwner(value.owner); assertBrowserExecutionGrant(value.grant);
  if (value.executionAuthorized ? typeof value.document !== 'string' || !value.document.length || value.document.length > 32 * 1024 * 1024 : value.document !== undefined) fail();
  return value as BrowserExecutionAdmission;
}
export const browserExecutionIdentity = (owner: BrowserExecutionOwner): BrowserExecutionIdentity => ({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision });
export async function inspectBrowserExecution(api: Api, selected: TavernHelperRuntimeSelection, signal?: AbortSignal) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(selected)) if (value) query.set(key, String(value));
  return assertBrowserExecutionInspection(await api(`/tavern-helper/browser/plan?${query}`, { signal }));
}
