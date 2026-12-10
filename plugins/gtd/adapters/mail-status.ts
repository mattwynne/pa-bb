import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { mailProvider, mailStatus, type MailStatus } from '../core/correspondence.ts';

/**
 * A conversation's mail status from Fastmail or Google Workspace, as its link says. The Project and Area doors share one
 * lookup: one call per conversation in flight, at most four in flight, none once GTD shuts down, each within 20 seconds.
 * A lookup it cannot make, or that fails, is answered unavailable; a failure writes its diagnostic.
 */
export function mailStatusLookup(sdk: BbPluginApi['sdk'], closing: () => boolean, diagnose: (stage: 'correspondence_mail', code: string) => void) {
  const pending = new Map<string, Promise<MailStatus>>();
  return (url: string) => {
    const existing = pending.get(url);
    if (existing) return existing;
    if (closing() || pending.size >= 4) return Promise.resolve({ status: 'unavailable' } as const);
    const fastmail = mailProvider(url) === 'fastmail';
    const lookup = sdk.plugins.callRpc<MailStatus>({
      pluginId: fastmail ? 'fastmail' : 'google-workspace',
      method: fastmail ? 'fastmailConversationStatus' : 'gmailConversationStatus', input: { url },
      outputSchema: mailStatus, signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      diagnose('correspondence_mail', 'source_unavailable');
      return { status: 'unavailable' } as const;
    }).finally(() => pending.delete(url));
    pending.set(url, lookup);
    return lookup;
  };
}
