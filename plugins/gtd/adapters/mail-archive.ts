import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../contract.ts';
import { GtdStopping } from '../domain/errors.ts';
import { withinLimit } from './time-limit.ts';

/** Just above MsgVault's own budgets (25 seconds for a search across accounts, 30 for a check that asks the mail provider). */
const searchLimit = 30_000, checkLimit = 35_000;

/**
 * MsgVault's archive search and conversation resolution, checked against the answers GTD's contract serves, each within
 * its own limit. Each throws on failure, and once GTD is shutting down throws without asking MsgVault.
 */
export const msgvaultArchive = (sdk: BbPluginApi['sdk'], closing: () => boolean, log: Pick<BbPluginApi['log'], 'warn'>) => ({
  search: (input: { query: string; limit: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping())
    : withinLimit(log, { service: 'msgvault', operation: 'searchArchivedMail', ms: searchLimit }, signal, limited => sdk.plugins.callRpc({
      pluginId: 'msgvault', method: 'searchArchivedMail', input, outputSchema: rpcContract.findArchivedMail.output, signal: limited })),
  resolve: (input: { account: string; id: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping())
    : withinLimit(log, { service: 'msgvault', operation: 'resolveArchivedConversation', ms: checkLimit }, signal, limited => sdk.plugins.callRpc({
      pluginId: 'msgvault', method: 'resolveArchivedConversation', input, outputSchema: rpcContract.verifyArchivedMail.output, signal: limited })),
});
