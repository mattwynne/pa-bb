const permanentOffset = Date.UTC(2026, 2, 8, 10);
const hour = 3_600_000;
const day = 24 * hour;
const before = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function vancouverDate(at: number) {
  if (at >= permanentOffset) return new Date(at - 7 * hour).toISOString().slice(0, 10);
  const fields = Object.fromEntries(before.formatToParts(at).map(part => [part.type, part.value]));
  return [fields.year, fields.month, fields.day].join('-');
}

export function vancouverMidnight(date: string) {
  const utc = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== date) throw new Error('Invalid Vancouver date.');
  return vancouverDate(utc + 7 * hour) === date ? utc + 7 * hour : utc + 8 * hour;
}

export function addDays(date: string, days: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * day).toISOString().slice(0, 10);
}

export function vancouverTime(at: number) {
  const time = at >= permanentOffset
    ? new Date(at - 7 * hour).toISOString().slice(11, 16)
    : new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Vancouver', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  return vancouverDate(at) + ' ' + time;
}
