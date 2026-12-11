import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../contract.ts';
import { GtdStopping } from '../domain/errors.ts';

/**
 * MsgVault's archive search and conversation resolution, checked against the answers GTD's contract serves. Each throws on
 * failure, and once GTD is shutting down throws without asking MsgVault.
 */
export const msgvaultArchive = (sdk: BbPluginApi['sdk'], closing: () => boolean) => ({
  search: (input: { query: string; limit: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping()) : sdk.plugins.callRpc({
    pluginId: 'msgvault', method: 'searchArchivedMail', input, outputSchema: rpcContract.findArchivedMail.output, signal }),
  resolve: (input: { account: string; id: number }, signal: AbortSignal) => closing() ? Promise.reject(new GtdStopping()) : sdk.plugins.callRpc({
    pluginId: 'msgvault', method: 'resolveArchivedConversation', input, outputSchema: rpcContract.verifyArchivedMail.output, signal }),
});
