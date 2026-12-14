import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fastmailPollMs } from '../application/fastmail-projection.ts';
import { fastmailAccount, fastmailAccountCheck, projectionChange, projectionInterval } from '../projection-contract.ts';
import type { Writes } from './writes.ts';

const savedSettings = z.object({
  enabledAccounts: z.array(fastmailAccount).max(1).optional(),
  pollSeconds: projectionInterval.optional(),
}).strict();
type Pass = 'applied' | 'incomplete' | 'unavailable';

export function projectionSettings(bb: BbPluginApi, db: ReturnType<BbPluginApi['storage']['database']>, writes: Writes) {
  db.exec(`CREATE TABLE IF NOT EXISTS correspondence_projection_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL
  )`);
  const entry = db.prepare('SELECT value FROM correspondence_projection_settings WHERE id = 1').get() as { value: string } | undefined;
  let saved: z.infer<typeof savedSettings> = {};
  try { if (entry) saved = savedSettings.parse(JSON.parse(entry.value)); }
  catch {
    bb.log.warn('GTD correspondence_projection_settings outcome=invalid_saved_settings');
    // A damaged record must never reactivate a legacy opt-in.
    saved = { enabledAccounts: [] };
  }
  const legacyId = fastmailAccount.shape.accountId.safeParse(process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT);
  const legacy = legacyId.success ? [{ provider: 'fastmail' as const, accountId: legacyId.data }] : [];
  const accounts = () => saved.enabledAccounts ?? legacy;
  const pollSeconds = () => saved.pollSeconds ?? fastmailPollMs(process.env.PA_GTD_FASTMAIL_POLL_SECONDS) / 1000;
  let binding = new AbortController();
  let lastPass: Pass | null = null;

  async function checkAccount(signal: AbortSignal) {
    try {
      return await bb.sdk.plugins.callRpc({
        pluginId: 'fastmail', method: 'projectProjectionAccount', input: null, outputSchema: fastmailAccountCheck,
        signal: AbortSignal.any([signal, writes.lifetime, AbortSignal.timeout(16_000)]),
      });
    } catch {
      if (!signal.aborted && !writes.closing()) bb.log.warn('GTD correspondence_projection_account outcome=unavailable');
      return { status: 'unavailable' as const };
    }
  }

  return {
    account: () => accounts()[0]?.accountId,
    pollMs: () => accounts().length ? pollSeconds() * 1000 : null,
    signal: () => binding.signal,
    record(pass: Pass) { lastPass = pass; },
    async status(signal: AbortSignal) {
      const fastmail = await checkAccount(signal);
      return { fastmail, enabledAccounts: accounts(), legacyAccount: saved.enabledAccounts === undefined && legacy.length > 0,
        pollSeconds: pollSeconds(), lastPass };
    },
    async change(input: z.infer<typeof projectionChange>, signal: AbortSignal,
      onChange: (accountChanged: boolean) => void) {
      writes.admit(signal);
      const prior = saved;
      if (input.action === 'enable') {
        const verified = await checkAccount(signal);
        writes.admit(signal);
        if (saved !== prior) return { outcome: 'settings_changed' as const };
        if (verified.status !== 'verified') return { outcome: 'account_unavailable' as const };
        if (verified.accountId !== input.account.accountId) return { outcome: 'account_changed' as const };
        if (verified.labels !== 'ready') return { outcome: 'labels_unavailable' as const };
      }
      const current = accounts();
      if (input.action !== 'set_interval' && current.length && !isDeepStrictEqual(current[0], input.account))
        return { outcome: 'account_changed' as const };
      const next = input.action === 'set_interval' ? { ...saved, pollSeconds: input.pollSeconds }
        : { ...saved, enabledAccounts: input.action === 'enable' ? [input.account] : [] };
      db.prepare(`INSERT INTO correspondence_projection_settings (id, value) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET value = excluded.value`).run(JSON.stringify(next));
      saved = next;
      const accountChanged = !isDeepStrictEqual(current, accounts());
      if (accountChanged) {
        binding.abort();
        binding = new AbortController();
        lastPass = null;
      }
      onChange(accountChanged);
      return { outcome: 'saved' as const };
    },
  };
}
