import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { archiveDateFailure, archiveSaveDates, scanArchiveSaveDates } from '../archive-savedate.ts';

const at = time => Date.parse('2026-12-03T' + time + 'Z');
const options = {
  username: 'login@example.test', password: 'synthetic-secret',
  mailboxId: 'box1', candidates: [{ id: 'Mfixture', receivedAt: at('10:00:00') }],
  window: { after: at('10:45:00'), checkedAt: at('11:00:00') },
};
const copy = (uid, saved, email = 'Mfixture') =>
  `* ${uid} FETCH (INTERNALDATE " 3-Dec-2026 02:00:00 -0800" UID ${uid} SAVEDATE ${saved} EMAILID (${email}))`;
const saved = time => `" 3-Dec-2026 ${time} +0000"`;

function transport(replace = {}) {
  const commands = [];
  let socket;
  const open = tls => {
    assert.deepEqual(tls, {
      host: 'imap.fastmail.com', port: 993, servername: 'imap.fastmail.com', rejectUnauthorized: true, minVersion: 'TLSv1.2',
    });
    socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const [tag, command, ...args] = chunk.toString().trimEnd().split(' ');
        const wire = [command, ...args].join(' ');
        commands.push(wire);
        const defaults = {
          LOGIN: [],
          CAPABILITY: ['* CAPABILITY IMAP4rev1 OBJECTID SAVEDATE SPECIAL-USE'],
          LIST: ['* LIST (\\HasNoChildren \\Archive) "/" "Saved mail"', '* LIST (\\Sent) "/" "Sent"'],
          EXAMINE: ['* OK [UIDVALIDITY 4]', '* OK [MAILBOXID (box1)]'],
          'UID SEARCH': ['* SEARCH 21 22'],
          'UID FETCH': [copy(21, saved('10:55:00')), copy(22, saved('10:52:00'))],
        };
        const key = command === 'UID' ? 'UID ' + args[0] : command;
        assert.ok(Object.hasOwn(defaults, key));
        const override = replace[key];
        const lines = typeof override === 'function' ? override(wire) : override ?? defaults[key];
        if (lines === 'pause') { done(); return; }
        const ending = typeof lines === 'string' ? lines : key === 'EXAMINE' ? 'OK [READ-ONLY]' : 'OK';
        const reply = [...(Array.isArray(lines) ? lines : []), tag + ' ' + ending].join('\r\n') + '\r\n';
        // Exercise fragmented TLS records independently of the IMAP line boundaries.
        socket.push(reply.slice(0, 3));
        socket.push(reply.slice(3));
        done();
      },
    });
    socket.push('* OK synthetic provider\r\n');
    return socket;
  };
  return { open, commands, get socket() { return socket; } };
}

test('examines the matching special-use mailbox and keeps the earliest validated surviving save', async () => {
  const fixture = transport();
  assert.deepEqual(await archiveSaveDates({ ...options, signal: new AbortController().signal }, fixture.open),
    new Map([['Mfixture', at('10:52:00')]]));
  assert.deepEqual(fixture.commands.slice(1), [
    'CAPABILITY', 'LIST (SPECIAL-USE) "" "*"', 'EXAMINE "Saved mail"', 'UID SEARCH EMAILID Mfixture',
    'UID FETCH 21,22 (UID EMAILID SAVEDATE INTERNALDATE)',
  ]);
  assert.equal(fixture.socket.destroyed, true);
});

const historical = { ...options, from: at('10:45:00'), to: at('11:00:00') };
const flagged = (uid, date, email, flags = '\\Seen') => copy(uid, date, email).slice(0, -1) + ` FLAGS (${flags}))`;

test('the historical scan checks both date limits and exact older copies of candidate EMAILIDs', async () => {
  const rows = [
    flagged(21, saved('10:52:00'), 'Mfirst'),
    flagged(22, saved('10:55:00'), 'Mfirst'),
    flagged(23, saved('11:00:00'), 'Mexclusive'),
    flagged(24, saved('10:57:00'), 'Mstale'),
    flagged(25, saved('10:00:00'), 'Mequal'),
    flagged(26, 'NIL', 'Mmissing'),
  ];
  const fixture = transport({
    'UID SEARCH': wire => wire.includes('SAVEDSINCE') ? ['* SEARCH 21 22 23 24 25 26'] : ['* SEARCH 15 21 22 24'],
    'UID FETCH': wire => wire.includes('15,') ? [flagged(15, saved('10:44:00'), 'Mstale'), rows[0], rows[1], rows[3]] : rows,
  });
  const result = await scanArchiveSaveDates({ ...historical, signal: new AbortController().signal }, fixture.open);
  assert.deepEqual(result, { searched: 6, candidates: 2, dates: new Map([['Mfirst', {
    saved: at('10:52:00'), internal: at('10:00:00'),
  }]]) });
  assert.ok(fixture.commands.includes('UID SEARCH UNDELETED SAVEDSINCE 2-Dec-2026 SAVEDBEFORE 5-Dec-2026'));
  assert.ok(fixture.commands.includes('UID SEARCH UNDELETED OR EMAILID Mfirst EMAILID Mstale'));
});

test('empty reconstruction differs from a changed or over-limit Archive scan', async () => {
  const input = { ...historical, signal: new AbortController().signal };
  const empty = transport({ 'UID SEARCH': ['* SEARCH'] });
  assert.deepEqual(await scanArchiveSaveDates(input, empty.open), { searched: 0, candidates: 0, dates: new Map() });
  assert.equal(empty.commands.some(command => command.startsWith('UID FETCH')), false);
  for (const [changes, category] of [
    [{ 'UID SEARCH': ['* SEARCH ' + Array.from({ length: 2501 }, (_, index) => index + 1).join(' ')] }, 'coverage_limit'],
    [{ 'UID SEARCH': ['* SEARCH 21'], 'UID FETCH': [flagged(21, saved('10:52:00'), 'Mfirst', '\\Deleted')] }, 'undeleted_unverified'],
    [{
      'UID SEARCH': wire => wire.includes('SAVEDSINCE') ? ['* SEARCH 21'] : ['* SEARCH'],
      'UID FETCH': [flagged(21, saved('10:52:00'), 'Mfirst')],
    }, 'archive_changed'],
  ]) {
    await assert.rejects(scanArchiveSaveDates(input, transport(changes).open), error =>
      archiveDateFailure(error).category === category);
  }
});

test('stale copies, missing dates, fallback dates and dates outside the observed window stay bounded', async () => {
  for (const date of [saved('10:44:00'), saved('10:45:00'), saved('11:00:01'), saved('10:00:00'), 'NIL', '"31-Nov-2026 10:52:00 +0000"']) {
    const fixture = transport({ 'UID FETCH': [
      copy(21, date), copy(22, saved(date.includes('11:00') ? '11:00:03' : '10:52:00')),
    ] });
    assert.equal((await archiveSaveDates({ ...options, signal: new AbortController().signal }, fixture.open)).size, 0);
  }
});

test('ambiguous mailbox, wrong object, incomplete fetch and provider errors fail closed with safe diagnostics', async () => {
  const cases = [
    [{ LOGIN: 'NO SYNTHETIC_PRIVATE_ERROR' }, 'authentication_failed', 'archive_imap_login'],
    [{ CAPABILITY: ['* CAPABILITY SPECIAL-USE OBJECTID'] }, 'capability_missing', 'archive_imap_capability'],
    [{ LIST: ['* LIST (\\Archive) "/" "One"', '* LIST (\\Archive) "/" "Two"'] }, 'archive_unverified', 'archive_imap_list'],
    [{ EXAMINE: ['* OK [MAILBOXID (otherBox)]'] }, 'archive_unverified', 'archive_imap_examine'],
    [{ 'UID FETCH': [copy(21, saved('10:52:00'), 'Mother'), copy(22, saved('10:52:00'))] }, 'read_failed', 'archive_imap_response'],
    [{ 'UID FETCH': [copy(21, saved('10:52:00'))] }, 'read_failed', 'archive_imap_fetch'],
    [{ 'UID SEARCH': ['* SEARCH 21 21'] }, 'read_failed', 'archive_imap_search'],
    [{ LIST: ['* LIST (\\Archive) "/" {5}', 'hello'] }, 'read_failed', 'archive_imap_response'],
  ];
  for (const [replies, status, stage] of cases) {
    const fixture = transport(replies);
    await assert.rejects(archiveSaveDates({ ...options, signal: new AbortController().signal }, fixture.open), error => {
      const failure = archiveDateFailure(error);
      assert.equal(failure.status, status);
      assert.equal(failure.stage, stage);
      assert.doesNotMatch(JSON.stringify(failure) + error.message, /SYNTHETIC_PRIVATE|synthetic-secret|example\.test/);
      return true;
    });
    assert.equal(fixture.socket.destroyed, true);
  }
});

test('abort stops a stalled read and closes the socket', async () => {
  const fixture = transport({ 'UID FETCH': 'pause' });
  const controller = new AbortController();
  const read = archiveSaveDates({ ...options, signal: controller.signal }, fixture.open);
  const rejected = assert.rejects(read);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('SYNTHETIC_PRIVATE_ERROR'));
  await rejected;
  assert.equal(fixture.socket.destroyed, true);
});
