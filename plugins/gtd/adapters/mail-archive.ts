import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../contract.ts';

/** MsgVault's archive search and conversation resolution, checked against the answers GTD's contract serves. Each throws on failure. */
export const msgvaultArchive = (sdk: BbPluginApi['sdk']) => ({
  search: (input: { query: string; limit: number }, signal: AbortSignal) => sdk.plugins.callRpc({
    pluginId: 'msgvault', method: 'searchArchivedMail', input, outputSchema: rpcContract.findArchivedMail.output, signal }),
  resolve: (input: { account: string; id: number }, signal: AbortSignal) => sdk.plugins.callRpc({
    pluginId: 'msgvault', method: 'resolveArchivedConversation', input, outputSchema: rpcContract.verifyArchivedMail.output, signal }),
});
