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

const localClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Vancouver', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function vancouverTime(at: number) {
  const time = at >= permanentOffset
    ? new Date(at - 7 * hour).toISOString().slice(11, 16)
    : localClock.format(at);
  return vancouverDate(at) + ' ' + time;
}

const labelDate = new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const labelDateWithYear = new Intl.DateTimeFormat('en-CA', {
  month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});
const labelTime = new Intl.DateTimeFormat('en-CA', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' });

export function shortVancouverDate(at: number, includeYear = false) {
  const local = Date.parse(vancouverDate(at) + 'T00:00:00Z');
  return (includeYear ? labelDateWithYear : labelDate).format(local);
}

export function shortVancouverTime(at: number) {
  const local = vancouverTime(at);
  const time = labelTime.format(Date.parse(local.replace(' ', 'T') + ':00Z'));
  const offset = vancouverRepeatedOffset(at, local);
  return offset ? `${time} (${offset})` : time;
}

export function vancouverRepeatedOffset(at: number, local = vancouverTime(at)) {
  if (at >= permanentOffset) return undefined;
  if (vancouverTime(at + hour) !== local && vancouverTime(at - hour) !== local) return undefined;
  const utcMinute = Math.floor(at / 60_000) * 60_000;
  const minutes = (Date.parse(local.replace(' ', 'T') + ':00Z') - utcMinute) / 60_000;
  const magnitude = Math.abs(minutes);
  return 'UTC' + (minutes < 0 ? '−' : '+') + String(Math.floor(magnitude / 60)).padStart(2, '0') +
    ':' + String(magnitude % 60).padStart(2, '0');
}

export function wallTime(value: string, timeZone: string) {
  const local = value.length === 16 ? value + ':00' : value;
  if (local.length !== 19 || !Number.isFinite(Date.parse(local + 'Z'))) throw new Error('Choose a timed calendar occurrence.');
  const utc = Date.parse(local + 'Z');
  if (timeZone === 'America/Vancouver' && value >= '2026-03-08T03:00') {
    return utc + 7 * 3600000;
  }
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  // Check the offsets on each side of the wall time. Reject holes and folds.
  const instants = new Set<number>();
  for (const sample of [utc - 86400000, utc, utc + 86400000]) {
    const offset = Date.parse(formatter.format(sample).replace(' ', 'T') + 'Z') - sample;
    const candidate = utc - offset;
    if (formatter.format(candidate).replace(' ', 'T') === local) instants.add(candidate);
  }
  if (instants.size !== 1) throw new Error('The calendar time is ambiguous in its timezone.');
  return [...instants][0];
}

export function calendarZone(zone: string) {
  return zone === 'America/Vancouver' ? 'Vancouver time' : zone;
}

export function vancouverProposalInZone(value: string | undefined, zone: string | undefined) {
  if (!value || !zone) return '';
  try {
    const timestamp = wallTime(value, 'America/Vancouver');
    if (zone === 'America/Vancouver') return value;
    return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(timestamp).replace(' ', 'T');
  } catch { return ''; }
}

export const historyRanges = ['24h', '1W', '1M', '3M', '1Y', '2Y', 'All'] as const;
export type HistoryRange = typeof historyRanges[number];

export function rangeStart(range: Exclude<HistoryRange, '24h'>, today: string, first: string) {
  if (range === 'All') return first;
  if (range === '1W') return addDays(today, -6);
  // Subtract the calendar period from the exclusive end, clamping at month end.
  const end = new Date(addDays(today, 1) + 'T00:00:00Z');
  const months = range === '2Y' ? 24 : range === '1Y' ? 12 : range === '1M' ? 1 : 3;
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - months, 1));
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
  start.setUTCDate(Math.min(end.getUTCDate(), last.getUTCDate()));
  return start.toISOString().slice(0, 10);
}

export function historyBounds(range: HistoryRange, now: number, first: number) {
  if (range === '24h') return { from: now - day, to: now + 1 };
  const today = vancouverDate(now);
  return { from: vancouverMidnight(rangeStart(range, today, vancouverDate(first))),
    to: vancouverMidnight(addDays(today, 1)) };
}
