import { connect } from 'node:tls';
import { addAbortListener } from 'node:events';
import { z } from 'zod';
import type { ArchiveDateStatus } from './contract.js';

const host = 'imap.fastmail.com';
const objectId = /^[A-Za-z0-9_-]{1,255}$/;
const printable = /^[\x20-\x7e]+$/;
const maxResponse = 64 * 1024;
const maxCopiesPerBatch = 100;
const day = 86_400_000;
export const archiveScanLimit = 2500;

export const imapUsername = z.email().max(320).regex(printable);
export const imapAppPassword = z.string().min(1).max(256).regex(printable);
export type ArchiveCandidate = { id: string; receivedAt: number };
export type ArchiveWindow = { after: number; checkedAt: number };
type ArchiveAccess = { username: string; password: string; mailboxId: string; signal: AbortSignal };
type DateRange = { from: number; to: number };
export type CompletionFolder = 'archive' | 'trash';
type CopyDate = { saved: number; internal: number };
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

class ImapError extends Error {
  readonly status: ArchiveDateStatus;
  readonly stage: string;
  readonly category: string;
  constructor(status: ArchiveDateStatus, stage: string, category: string) {
    super('Fastmail Archive date evidence is unavailable.');
    this.status = status;
    this.stage = stage;
    this.category = category;
  }
}

const malformed = () => new ImapError('read_failed', 'archive_imap_response', 'invalid_response');
const quote = (value: string) => '"' + value.replace(/["\\]/g, '\\$&') + '"';

// Only the server's bounded, line-oriented metadata responses are needed.
// Literal payloads, referrals and continuations are outside this reader.
async function* responseLines(socket: NodeJS.ReadableStream) {
  let buffer = '';
  for await (const chunk of socket) {
    buffer += chunk.toString('latin1');
    let end: number;
    while ((end = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (line.length > maxResponse || /[\r\n\x00]|\{\d+\+?\}$/.test(line)) throw malformed();
      yield line;
    }
    if (buffer.length > maxResponse) throw malformed();
  }
}

function imapDate(value: string | undefined) {
  const match = /^"([ 0-3]\d)-([A-Za-z]{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)"$/.exec(value ?? '');
  if (!match) return undefined;
  const [, day, month, year, hour, minute, second, sign, zoneHour, zoneMinute] = match;
  const monthIndex = months.findIndex(value => value.toLowerCase() === month.toLowerCase());
  if (monthIndex < 0 || +year < 1970 || +day < 1 || +hour > 23 || +minute > 59 || +second > 59 ||
      +zoneHour > 23 || +zoneMinute > 59) return undefined;
  const date = new Date(Date.UTC(+year, monthIndex, +day, +hour, +minute, +second));
  if (date.getUTCMonth() !== monthIndex) return undefined;
  return date.getTime() - (sign === '+' ? 1 : -1) * (+zoneHour * 60 + +zoneMinute) * 60_000;
}

function readCopy(line: string) {
  const response = /^\* ([1-9]\d*) FETCH \((.*)\)$/i.exec(line);
  if (!response) throw malformed();
  const attributes = new Map<string, string>();
  let rest = response[2];
  while (rest) {
    const item = /^(UID|EMAILID|SAVEDATE|INTERNALDATE|FLAGS) (\d+|\([^()]*\)|"[^"]*"|NIL)(?: |$)/i.exec(rest);
    if (!item || attributes.has(item[1].toUpperCase())) throw malformed();
    attributes.set(item[1].toUpperCase(), item[2]);
    rest = rest.slice(item[0].length);
  }
  const uid = attributes.get('UID');
  const email = /^\(([A-Za-z0-9_-]{1,255})\)$/.exec(attributes.get('EMAILID') ?? '')?.[1];
  if (!uid || !/^[1-9]\d{0,9}$/.test(uid) || +uid > 0xffffffff || !email) throw malformed();
  const saved = imapDate(attributes.get('SAVEDATE'));
  const internal = imapDate(attributes.get('INTERNALDATE'));
  const flags = /^\(([^()]*)\)$/.exec(attributes.get('FLAGS') ?? '')?.[1];
  return {
    uid, email, sequence: Number(response[1]), saved, internal, date: saved !== undefined && internal !== undefined && saved > internal ? { saved, internal } : null,
    deleted: flags === undefined ? undefined : flags.toUpperCase().split(' ').includes('\\DELETED'),
  };
}

export type CompletionCopy = Pick<ReturnType<typeof readCopy>, 'saved' | 'internal'>;
export const completionCopyLimit = 50_000;
export function earliestVerifiedSave(copies: CompletionCopy[] | undefined, received: number, checkedAt: number) {
  let saved = Infinity;
  for (const copy of copies ?? []) {
    if (copy.internal === Math.floor(received / 1000) * 1000 && copy.saved !== undefined &&
      copy.saved > received && copy.saved + 1000 <= checkedAt) saved = Math.min(saved, copy.saved);
  }
  return Number.isFinite(saved) ? saved : undefined;
}
type ArchiveReader = {
  scan: () => Promise<{ copies: Map<string, CompletionCopy[]>; deleted: number; deletedIds: Set<string> }>;
  search: (keys: string, limit?: number) => Promise<string[]>;
  readCopies: (uids: string[], requireUndeleted?: boolean) => Promise<ReturnType<typeof readCopy>[]>;
};

async function examineArchive<T>(options: ArchiveAccess, timeout: number, open: typeof connect,
  read: (reader: ArchiveReader) => Promise<T>, role: CompletionFolder = 'archive', scan = false) {
  const { username, password, mailboxId } = options;
  if (!imapUsername.safeParse(username).success || !imapAppPassword.safeParse(password).success) {
    throw new ImapError('incomplete', 'archive_imap_settings', 'invalid_configuration');
  }
  if (!objectId.test(mailboxId)) throw new ImapError('archive_unverified', 'archive_imap_examine', 'mailbox_mismatch');
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]);
  signal.throwIfAborted();
  let stage = 'archive_imap_connect';
  const socket = open({ host, port: 993, servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  const abort = addAbortListener(signal, () => socket.destroy());
  try {
    const lines = responseLines(socket);
    const greeting = (await lines.next()).value;
    if (typeof greeting !== 'string' || !/^\* OK(?: |$)/i.test(greeting)) throw malformed();
    let nextTag = 0;
    async function command(request: string, rejection: ArchiveDateStatus = 'read_failed') {
      signal.throwIfAborted();
      const tag = 'A' + ++nextTag;
      socket.write(tag + ' ' + request + '\r\n');
      const untagged: string[] = [];
      let size = 0;
      for (;;) {
        const line = (await lines.next()).value;
        if (typeof line !== 'string') throw new ImapError('read_failed', stage, 'transport');
        size += line.length + 2;
        if (size > maxResponse || untagged.length > 256) throw new ImapError('read_failed', stage, 'response_limit');
        if (line.startsWith(tag + ' ')) {
          if (!/^OK(?: |$)/i.test(line.slice(tag.length + 1))) throw new ImapError(rejection, stage, 'provider_rejected');
          return { untagged, completion: line.slice(tag.length + 1) };
        }
        if (!line.startsWith('* ') || /^\* (?:BYE|VANISHED|\d+ EXPUNGE)(?: |$)/i.test(line)) throw malformed();
        untagged.push(line);
      }
    }

    stage = 'archive_imap_login';
    await command('LOGIN ' + quote(username) + ' ' + quote(password), 'authentication_failed');
    stage = 'archive_imap_capability';
    const capability = (await command('CAPABILITY')).untagged.filter(line => /^\* CAPABILITY /i.test(line));
    const flags = capability.length === 1 ? capability[0].toUpperCase().split(' ') : [];
    if (!['OBJECTID', 'SAVEDATE', 'SPECIAL-USE'].every(flag => flags.includes(flag))) {
      throw new ImapError('capability_missing', stage, 'capability_missing');
    }
    stage = 'archive_imap_list';
    const listed = (await command('LIST (SPECIAL-USE) "" "*"')).untagged.filter(line => /^\* LIST /i.test(line));
    const matching = listed.filter(line => /^\* LIST \(([^)]*)\)/i.exec(line)?.[1]
      .toUpperCase().split(' ').includes('\\' + role.toUpperCase()));
    const box = matching.length === 1 && /^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\["\\])*"|NIL) ("(?:[^"\\]|\\["\\])*"|[^ "\\(){}%*\[\]]+)$/i.exec(matching[0]);
    if (!box || /(?:^| )\\Noselect(?: |$)/i.test(box[1]) || !printable.test(box[2]) || box[2].length > 1026) {
      throw new ImapError('archive_unverified', stage, 'special_use_unverified');
    }
    const selection = 'EXAMINE ' + (box[2].startsWith('"') ? box[2] : quote(box[2])) +
      (scan && flags.includes('CONDSTORE') ? ' (CONDSTORE)' : '');
    async function examine() {
      stage = 'archive_imap_examine';
      const selected = await command(selection, 'archive_unverified');
      const mailbox = selected.untagged.filter(line => /^\* OK \[MAILBOXID\b/i.test(line));
      const selectedId = mailbox.length === 1 && /^\* OK \[MAILBOXID \(([A-Za-z0-9_-]{1,255})\)\](?: |$)/i.exec(mailbox[0])?.[1];
      if (!/^OK \[READ-ONLY\](?: |$)/i.test(selected.completion) || selectedId !== mailboxId) {
        throw new ImapError('archive_unverified', stage, 'mailbox_mismatch');
      }
      return selected.untagged;
    }
    const selected = await examine();

    const reader: ArchiveReader = {
      async scan() {
        const snapshot = completionSnapshot(selected);
        if (snapshot.count > completionCopyLimit) throw new ImapError('read_failed', stage, 'coverage_limit');
        const copies = new Map<string, CompletionCopy[]>();
        const deletedIds = new Set<string>();
        let lastUid = 0;
        let deleted = 0;
        for (let start = 1; start <= snapshot.count; start += 100) {
          const end = Math.min(snapshot.count, start + 99);
          stage = 'completion_imap_fetch';
          const response = await command('FETCH ' + start + ':' + end + ' (UID EMAILID SAVEDATE INTERNALDATE FLAGS)');
          const rows: ReturnType<typeof readCopy>[] = [];
          for (const line of response.untagged) {
            if (/^\* \d+ FETCH\b/i.test(line)) rows.push(readCopy(line));
            else if (/^\* \d+ EXISTS$/i.test(line) && line !== `* ${snapshot.count} EXISTS`) {
              throw new ImapError('read_failed', stage, 'mailbox_changed');
            }
          }
          if (rows.length !== end - start + 1) throw new ImapError('read_failed', stage, 'incomplete_fetch');
          rows.sort((a, b) => a.sequence - b.sequence);
          for (const [index, row] of rows.entries()) {
            const uid = Number(row.uid);
            if (row.sequence !== start + index || uid <= lastUid || uid >= snapshot.uidNext || row.deleted === undefined) {
              throw new ImapError('read_failed', stage, 'mailbox_changed');
            }
            lastUid = uid;
            if (row.deleted) {
              deleted++;
              deletedIds.add(row.email);
              continue;
            }
            const group = copies.get(row.email) ?? [];
            group.push({ saved: row.saved, internal: row.internal });
            copies.set(row.email, group);
          }
        }
        const final = completionSnapshot(await examine());
        if (snapshot.count !== final.count || snapshot.uidValidity !== final.uidValidity ||
          snapshot.uidNext !== final.uidNext || snapshot.modseq !== final.modseq) {
          throw new ImapError('read_failed', 'completion_imap_confirm', 'mailbox_changed');
        }
        return { copies, deleted, deletedIds };
      },
      async search(keys, limit = maxCopiesPerBatch) {
      stage = 'archive_imap_search';
      const search = await command('UID SEARCH ' + keys);
      const found = search.untagged.filter(line => /^\* SEARCH(?: |$)/i.test(line));
      if (found.length !== 1 || !/^\* SEARCH(?: [1-9]\d{0,9})*$/i.test(found[0])) throw malformed();
      const uids = found[0].split(' ').slice(2);
      if (uids.length > limit) throw new ImapError('read_failed', stage, 'coverage_limit');
      if (new Set(uids).size !== uids.length || uids.some(uid => +uid > 0xffffffff)) {
        throw new ImapError('read_failed', stage, 'uid_limit_or_mismatch');
      }
      return uids;
    }, async readCopies(uids, requireUndeleted = false) {
      if (!uids.length) return [];
      stage = 'archive_imap_fetch';
      const remaining = new Set(uids);
      const fetched = await command('UID FETCH ' + uids.join(',') +
        (requireUndeleted ? ' (UID EMAILID SAVEDATE INTERNALDATE FLAGS)' : ' (UID EMAILID SAVEDATE INTERNALDATE)'));
      const copies: ReturnType<typeof readCopy>[] = [];
      for (const line of fetched.untagged) {
        if (!/^\* \d+ FETCH\b/i.test(line)) continue;
        const copy = readCopy(line);
        if (!remaining.delete(copy.uid)) throw malformed();
        if (requireUndeleted && copy.deleted !== false) {
          throw new ImapError('read_failed', stage, 'undeleted_unverified');
        }
        copies.push(copy);
      }
      if (remaining.size) throw new ImapError('read_failed', stage, 'incomplete_fetch');
      return copies;
    } };
    const result = await read(reader);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (error instanceof ImapError) throw error;
    throw new ImapError('read_failed', stage, signal.aborted ? 'cancelled_or_timed_out' : 'transport');
  } finally {
    abort[Symbol.dispose]();
    socket.destroy();
  }
}

async function earliestCopies(reader: ArchiveReader, ids: string[], undeleted = false, requiredUids?: Set<string>) {
  const dates = new Map<string, CopyDate | null>();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const batch = new Set(ids.slice(offset, offset + 20));
    const key = [...batch].map(id => 'EMAILID ' + id).join(' ');
    const uids = await reader.search((undeleted ? 'UNDELETED ' : '') + 'OR '.repeat(batch.size - 1) + key);
    for (const { uid, email, date } of await reader.readCopies(uids, undeleted)) {
      if (!batch.has(email)) throw malformed();
      requiredUids?.delete(uid);
      const first = dates.get(email);
      if (date === null || first === null) dates.set(email, null);
      else if (!first || date.saved < first.saved) dates.set(email, date);
      else if (date.saved === first.saved && date.internal !== first.internal) dates.set(email, null);
    }
  }
  if (requiredUids?.size) throw new ImapError('read_failed', 'archive_imap_fetch', 'archive_changed');
  return dates;
}

export async function archiveSaveDates(options: ArchiveAccess & { candidates: ArchiveCandidate[]; window: ArchiveWindow }, open = connect) {
  return readCandidateSaveDates(options, 'archive', false, open);
}

export async function completionSaveDates(options: ArchiveAccess & { candidates: ArchiveCandidate[]; window: ArchiveWindow },
  role: CompletionFolder, open = connect) {
  return readCandidateSaveDates(options, role, true, open);
}

async function readCandidateSaveDates(options: ArchiveAccess & { candidates: ArchiveCandidate[]; window: ArchiveWindow },
  role: CompletionFolder, undeleted: boolean, open: typeof connect) {
  const candidates = options.candidates.filter(row => objectId.test(row.id));
  const dates = new Map<string, number>();
  if (!candidates.length) return dates;
  return examineArchive(options, 8_000, open, async reader => {
    const copies = await earliestCopies(reader, candidates.map(row => row.id), undeleted);
    for (const { id, receivedAt } of candidates) {
      const date = copies.get(id);
      // IMAP dates are whole seconds. Require the full second to fit the observation.
      if (date && date.saved > receivedAt && (!undeleted || date.internal === Math.floor(receivedAt / 1000) * 1000) && date.saved > options.window.after && date.saved + 1000 <= options.window.checkedAt) {
        dates.set(id, date.saved);
      }
    }
    return dates;
  }, role);
}

function searchDay(ms: number) {
  const date = new Date(ms);
  return `${date.getUTCDate()}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

export async function scanArchiveSaveDates(options: ArchiveAccess & DateRange, open = connect) {
  const { from, to } = options;
  const inRange = (date: CopyDate) => date.saved >= from && date.saved < to;
  return examineArchive(options, 24_000, open, async reader => {
    // RFC 8514 search keys use calendar dates. Pad for server zone offsets and
    // check the exact instant before pairing or retaining any observation.
    const uids = await reader.search(`UNDELETED SAVEDSINCE ${searchDay(from - day)} SAVEDBEFORE ${searchDay(to + 2 * day)}`, archiveScanLimit);
    const ids = new Set<string>();
    const required = new Set<string>();
    for (let offset = 0; offset < uids.length; offset += maxCopiesPerBatch) {
      for (const { uid, email, date } of await reader.readCopies(uids.slice(offset, offset + maxCopiesPerBatch), true)) {
        if (date && inRange(date)) {
          ids.add(email);
          required.add(uid);
        }
      }
    }
    // A newer copy in the target week cannot date entry into a membership
    // that an older surviving copy already occupied.
    const dates = await earliestCopies(reader, [...ids], true, required);
    return { searched: uids.length, candidates: ids.size,
      dates: new Map([...dates].flatMap(([id, date]) => date && inRange(date) ? [[id, date] as const] : [])) };
  });
}

export function archiveDateFailure(error: unknown) {
  return error instanceof ImapError ? { status: error.status, stage: error.stage, category: error.category }
    : { status: 'read_failed' as const, stage: 'archive_imap_read', category: 'unknown' };
}

function completionSnapshot(lines: string[]) {
  function single(pattern: RegExp) {
    const values = lines.flatMap(line => pattern.exec(line)?.[1] ?? []);
    if (values.length !== 1) throw new ImapError('read_failed', 'completion_imap_snapshot', 'snapshot_unverified');
    return values[0];
  }
  const count = Number(single(/^\* (0|[1-9]\d{0,9}) EXISTS$/i));
  const uidValidity = Number(single(/^\* OK \[UIDVALIDITY ([1-9]\d{0,9})\](?: |$)/i));
  const uidNext = Number(single(/^\* OK \[UIDNEXT ([1-9]\d{0,9})\](?: |$)/i));
  const modseq = single(/^\* OK \[HIGHESTMODSEQ ([1-9][0-9]{0,19})\](?: |$)/i);
  if (uidValidity > 0xffffffff || uidNext > 0xffffffff) {
    throw new ImapError('read_failed', 'completion_imap_snapshot', 'snapshot_unverified');
  }
  return { count, uidValidity, uidNext, modseq };
}

export function scanCompletionCopies(options: ArchiveAccess, role: CompletionFolder, open = connect) {
  return examineArchive(options, 150_000, open, reader => reader.scan(), role, true);
}
