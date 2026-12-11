import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../contract.ts';
import { GtdStopping } from '../domain/errors.ts';
import { withinLimit } from './time-limit.ts';

/** MsgVault's limit, the figure GTD's Fastmail and Google Workspace lookups have. */
const archiveLimit = 20_000;

/**
 * MsgVault's archive search and conversation resolution, checked against the answers GTD's contract serves, each within
 * 20 seconds. Each throws on failure, and once GTD is shutting down throws without asking MsgVault.
 */
export const msgvaultArchive = (sdk: BbPluginApi['sdk'], closing: () => boolean, log: Pick<BbPluginApi['log'], 'warn'>) => ({
  search: (input: { query: string; limit: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping())
    : withinLimit(log, { service: 'msgvault', operation: 'searchArchivedMail', ms: archiveLimit }, signal, limited => sdk.plugins.callRpc({
      pluginId: 'msgvault', method: 'searchArchivedMail', input, outputSchema: rpcContract.findArchivedMail.output, signal: limited })),
  resolve: (input: { account: string; id: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping())
    : withinLimit(log, { service: 'msgvault', operation: 'resolveArchivedConversation', ms: archiveLimit }, signal, limited => sdk.plugins.callRpc({
      pluginId: 'msgvault', method: 'resolveArchivedConversation', input, outputSchema: rpcContract.verifyArchivedMail.output, signal: limited })),
});
