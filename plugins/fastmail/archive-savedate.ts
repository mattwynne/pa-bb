import { connect } from 'node:tls';
import { addAbortListener } from 'node:events';
import { z } from 'zod';
import type { ArchiveDateStatus } from './contract.js';

const host = 'imap.fastmail.com';
const objectId = /^[A-Za-z0-9_-]{1,255}$/;
const printable = /^[\x20-\x7e]+$/;
const maxResponse = 64 * 1024;
const maxCopiesPerBatch = 100;

export const imapUsername = z.email().max(320).regex(printable);
export const imapAppPassword = z.string().min(1).max(256).regex(printable);
export type ArchiveCandidate = { id: string; receivedAt: number };
export type ArchiveWindow = { after: number; checkedAt: number };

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
  const monthIndex = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(month.toLowerCase());
  if (monthIndex < 0 || +year < 1970 || +day < 1 || +hour > 23 || +minute > 59 || +second > 59 ||
      +zoneHour > 23 || +zoneMinute > 59) return undefined;
  const date = new Date(Date.UTC(+year, monthIndex, +day, +hour, +minute, +second));
  if (date.getUTCMonth() !== monthIndex) return undefined;
  return date.getTime() - (sign === '+' ? 1 : -1) * (+zoneHour * 60 + +zoneMinute) * 60_000;
}

function readCopy(line: string) {
  const response = /^\* [1-9]\d* FETCH \((.*)\)$/i.exec(line);
  if (!response) throw malformed();
  const attributes = new Map<string, string>();
  let rest = response[1];
  while (rest) {
    const item = /^(UID|EMAILID|SAVEDATE|INTERNALDATE) (\d+|\([A-Za-z0-9_-]{1,255}\)|"[^"]*"|NIL)(?: |$)/i.exec(rest);
    if (!item || attributes.has(item[1].toUpperCase())) throw malformed();
    attributes.set(item[1].toUpperCase(), item[2]);
    rest = rest.slice(item[0].length);
  }
  const uid = attributes.get('UID');
  const email = /^\(([A-Za-z0-9_-]{1,255})\)$/.exec(attributes.get('EMAILID') ?? '')?.[1];
  if (!uid || !/^[1-9]\d{0,9}$/.test(uid) || +uid > 0xffffffff || !email) throw malformed();
  const saved = imapDate(attributes.get('SAVEDATE'));
  const internal = imapDate(attributes.get('INTERNALDATE'));
  return { uid, email, saved: saved !== undefined && internal !== undefined && saved > internal ? saved : null };
}

export async function archiveSaveDates(options: {
  username: string; password: string; mailboxId: string; candidates: ArchiveCandidate[];
  window: ArchiveWindow; signal: AbortSignal;
}, open = connect) {
  const { username, password, mailboxId, window } = options;
  if (!imapUsername.safeParse(username).success || !imapAppPassword.safeParse(password).success) {
    throw new ImapError('incomplete', 'archive_imap_settings', 'invalid_configuration');
  }
  if (!objectId.test(mailboxId)) throw new ImapError('archive_unverified', 'archive_imap_examine', 'mailbox_mismatch');
  const candidates = options.candidates.filter(row => objectId.test(row.id));
  const dates = new Map<string, number>();
  if (!candidates.length) return dates;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(8_000)]);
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
    const archive = listed.filter(line => /^\* LIST \(([^)]*)\)/i.exec(line)?.[1]
      .toUpperCase().split(' ').includes('\\ARCHIVE'));
    const box = archive.length === 1 && /^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\["\\])*"|NIL) ("(?:[^"\\]|\\["\\])*"|[^ "\\(){}%*\[\]]+)$/i.exec(archive[0]);
    if (!box || /(?:^| )\\Noselect(?: |$)/i.test(box[1]) || !printable.test(box[2]) || box[2].length > 1026) {
      throw new ImapError('archive_unverified', stage, 'special_use_unverified');
    }
    stage = 'archive_imap_examine';
    const selected = await command('EXAMINE ' + (box[2].startsWith('"') ? box[2] : quote(box[2])), 'archive_unverified');
    const mailbox = selected.untagged.filter(line => /^\* OK \[MAILBOXID\b/i.test(line));
    const selectedId = mailbox.length === 1 && /^\* OK \[MAILBOXID \(([A-Za-z0-9_-]{1,255})\)\](?: |$)/i.exec(mailbox[0])?.[1];
    if (!/^OK \[READ-ONLY\](?: |$)/i.test(selected.completion) || selectedId !== mailboxId) {
      throw new ImapError('archive_unverified', stage, 'mailbox_mismatch');
    }

    for (let offset = 0; offset < candidates.length; offset += 20) {
      const batch = new Map(candidates.slice(offset, offset + 20).map(row => [row.id, row.receivedAt]));
      const key = [...batch.keys()].map(id => 'EMAILID ' + id).join(' ');
      stage = 'archive_imap_search';
      const search = await command('UID SEARCH ' + 'OR '.repeat(batch.size - 1) + key);
      const found = search.untagged.filter(line => /^\* SEARCH(?: |$)/i.test(line));
      if (found.length !== 1 || !/^\* SEARCH(?: [1-9]\d{0,9})*$/i.test(found[0])) throw malformed();
      const uids = found[0].split(' ').slice(2);
      const remaining = new Set(uids);
      if (uids.length > maxCopiesPerBatch || remaining.size !== uids.length || uids.some(uid => +uid > 0xffffffff)) {
        throw new ImapError('read_failed', stage, 'uid_limit_or_mismatch');
      }
      if (!uids.length) continue;
      stage = 'archive_imap_fetch';
      const fetched = await command('UID FETCH ' + uids.join(',') + ' (UID EMAILID SAVEDATE INTERNALDATE)');
      const copies = new Map<string, number | null>();
      for (const line of fetched.untagged) {
        if (!/^\* \d+ FETCH\b/i.test(line)) continue;
        const { uid, email, saved } = readCopy(line);
        if (!remaining.delete(uid) || !batch.has(email)) throw malformed();
        const earliest = copies.get(email);
        copies.set(email, saved === null || earliest === null ? null : Math.min(saved, earliest ?? saved));
      }
      if (remaining.size) throw new ImapError('read_failed', stage, 'incomplete_fetch');
      for (const [email, saved] of copies) {
        // IMAP dates are whole seconds. Require the full second to fit the observation.
        if (saved !== null && saved > batch.get(email)! && saved > window.after && saved + 1000 <= window.checkedAt) {
          dates.set(email, saved);
        }
      }
    }
    signal.throwIfAborted();
    return dates;
  } catch (error) {
    if (error instanceof ImapError) throw error;
    throw new ImapError('read_failed', stage, signal.aborted ? 'cancelled_or_timed_out' : 'transport');
  } finally {
    abort[Symbol.dispose]();
    socket.destroy();
  }
}

export function archiveDateFailure(error: unknown) {
  return error instanceof ImapError ? { status: error.status, stage: error.stage, category: error.category }
    : { status: 'read_failed' as const, stage: 'archive_imap_read', category: 'unknown' };
}
