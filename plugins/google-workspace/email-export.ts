import { z } from 'zod';
import { gmailArchive, MailReadError } from './email-archive.js';
import { category } from './diagnostic.mjs';

// The consumer validates this versioned wire contract independently. PA
// plugins are installable packages and do not import one another's source.
const maxBytes = 4 * 1024 * 1024;
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const mailbox = z.email().max(320);
const input = z.object({ account: mailbox, messageId }).strict();
const output = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), mailbox, messageId, mime: z.string().min(4).max(Math.ceil(maxBytes / 3) * 4) }).strict(),
  z.object({ status: z.enum(['access_missing', 'mismatch', 'missing', 'malformed', 'too_large', 'unavailable', 'cancelled']) }).strict(),
]);
export const gmailExportContract = { emailExportOriginalV1: { input, output } };

export function gmailExportOriginal(auth: {
  list(): Promise<{ subject: string; email: string }[]>;
  accessSubject(subject: string): Promise<string>;
}, request: typeof fetch | undefined, diagnose: (stage: string, category: string) => void) {
  return async (selection: z.infer<typeof input>, signal: AbortSignal): Promise<z.infer<typeof output>> => {
    let stage = 'export_account';
    try {
      signal.throwIfAborted();
      const matches = async () => (await auth.list()).filter(item => item.email.toLowerCase() === selection.account.toLowerCase());
      const accounts = await matches();
      if (accounts.length !== 1) {
        const status = accounts.length ? 'mismatch' : 'access_missing';
        diagnose(stage, status);
        return { status };
      }
      const [selected] = accounts;
      const ensureCurrent = async () => {
        const current = await matches();
        signal.throwIfAborted();
        if (current.length !== 1 || current[0].subject !== selected.subject) throw new MailReadError('message_mismatch');
      };
      const reader = gmailArchive(async subject => {
        const token = await auth.accessSubject(subject);
        await ensureCurrent();
        return token;
      }, request);
      stage = 'export_mime';
      const raw = await reader.readMessage(selected.subject, selection.messageId, signal, { maxBytes });
      await ensureCurrent();
      if (raw.status === 'ok')
        return { status: 'ok', mailbox: selected.email, messageId: selection.messageId, mime: raw.bytes.toString('base64') };
      diagnose(stage, raw.status);
      return raw;
    } catch (error) {
      const reason = error instanceof MailReadError ? error.category : category(error);
      const status = signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError') ? 'cancelled'
        : reason === 'message_mismatch' || reason === 'identity' ? 'mismatch'
        : ['authorization', 'account_missing', 'configuration', 'scope_required'].includes(reason) ? 'access_missing'
        : ['raw_invalid', 'raw_missing', 'invalid_response'].includes(reason) ? 'malformed' : 'unavailable';
      diagnose(stage, status);
      return { status };
    }
  };
}
