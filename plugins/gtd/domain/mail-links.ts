// Which mail provider a saved conversation link belongs to, and the local calendar day GTD dates snoozes by.

/** `gmail` or `fastmail` for a conversation link GTD can look up, otherwise null. */
export function mailProvider(value: string) {
  if (/[\x00-\x20\x7f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.origin === 'https://mail.google.com' && url.pathname.startsWith('/mail/')) return 'gmail';
    if (url.origin === 'https://app.fastmail.com' && url.pathname.startsWith('/mail/')) return 'fastmail';
    return null;
  } catch { return null; }
}

/** The calendar day in Vancouver: UTC−07:00 from 8 March 2026, and the historical rules before. */
const historicalPacific = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Vancouver',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const permanentPacificFrom = Date.UTC(2026, 2, 8, 10);
export const correspondenceDate = (now: number) => now < permanentPacificFrom
  ? historicalPacific.format(now)
  : new Date(now - 7 * 60 * 60_000).toISOString().slice(0, 10);
