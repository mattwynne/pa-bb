import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { completionHistory, completionKey, completionPoll, firstCompletion } from '../inbox-zero-completion.ts';
import { scanCompletionCopies, archiveDateFailure } from '../archive-savedate.ts';

const at = time => Date.parse('2024-12-01T' + time + 'Z');
const receipt = at('10:00:00');
const archiveAt = at('10:30:00');
const trashAt = at('16:00:00');
const range = { from: receipt, to: trashAt + 1 };
const imap = { username: 'login@example.test', password: 'SECRET', signal: new AbortController().signal };
const boxes = new Map([
  ['a', { id: 'a', role: 'archive', rights: { mayReadItems: true } }],
  ['t', { id: 't', role: 'trash', rights: { mayReadItems: true } }],
]);
const date = saved => ({ saved, internal: receipt });

function fixture({ missing = false, change = false, cap = false, mismatch = false } = {}) {
  const archive = new Map([['Mmove', [date(archiveAt + 1000), date(archiveAt)]], ['Mboth', [date(archiveAt)]],
    ['Mundated', [date(receipt)]], ['Mnil', [date(undefined)]]]);
  const trash = new Map([['Mmove', [date(trashAt)]], ['Mboth', [date(archiveAt)]], ['Mtrash', [date(trashAt)]]]);
  let query = 0, calls = 0, scans = 0;
  const client = { accountId: 'u123', matchesLogin: (login, exact) => login === imap.username && exact === true && !mismatch,
    async mailboxes() { return { boxes }; },
    async call(method, args) {
      if (method === 'Email/query') {
        query++;
        assert.equal(args.limit, 0);
        return { queryState: change ? String(query) : 's', ids: [], position: 0, canCalculateChanges: true,
          total: cap ? 50_001 : (args.filter.inMailbox === 'a' ? archive : trash).size };
      }
      assert.equal(method, 'Email/get');
      calls++;
      assert.deepEqual(args.properties, ['id', 'mailboxIds', 'receivedAt']);
      assert.ok(args.ids.length <= 50);
      return { list: args.ids.filter(row => !missing || row !== 'Mmove').map(id => ({
        id, receivedAt: new Date(receipt).toISOString(), mailboxIds: {
          ...(archive.has(id) ? { a: true } : {}), ...(trash.has(id) ? { t: true } : {}),
        },
      })), notFound: missing ? ['Mmove'] : [] };
    } };
  const scan = async (options, role) => {
    scans++;
    assert.deepEqual([role, options.mailboxId], role === 'archive' ? ['archive', 'a'] : ['trash', 't']);
    return { copies: role === 'archive' ? archive : trash, deleted: 0 };
  };
  return { client, scan, counts: () => ({ scans, query, calls }) };
}

test('10:00 receipt, 10:30 Archive and 16:00 Trash count once, at the earliest verified surviving save', async () => {
  const f = fixture();
  const output = await completionHistory(f.client, range, imap, assert.fail, f.scan);
  assert.equal(output.status, 'verified');
  assert.equal(output.distinct, 5);
  assert.equal(output.copies, 8);
  assert.equal(output.usable, 3);
  assert.equal(output.ambiguous, 1);
  assert.equal(output.missing, 1);
  assert.deepEqual(output.entries, [
    [completionKey('u123', 'Mmove'), archiveAt, 'archive'],
    [completionKey('u123', 'Mboth'), archiveAt, 'unknown'],
    [completionKey('u123', 'Mtrash'), trashAt, 'trash'],
  ]);
  assert.notEqual(completionKey('u123', 'Mmove'), completionKey('another', 'Mmove'));
  assert.doesNotMatch(JSON.stringify(output), /Mmove|Mboth|Mtrash|login@example/);
  assert.deepEqual(firstCompletion({ archive: archiveAt }, true, true), { savedAt: archiveAt, role: 'unknown' });
});

test('short reads, changed snapshots, limit and identity refusal return no misleading candidate totals', async () => {
  for (const [options, reason] of [
    [{ missing: true }, 'changed'], [{ change: true }, 'changed'],
    [{ cap: true }, 'coverage_limit'], [{ mismatch: true }, 'identity'],
  ]) {
    const f = fixture(options);
    const diagnoses = [];
    assert.deepEqual(await completionHistory(f.client, range, imap, (...args) => diagnoses.push(args), f.scan),
      { status: 'unavailable', reason });
    if (options.cap || options.mismatch) assert.equal(f.counts().scans, 0);
    assert.doesNotMatch(JSON.stringify(diagnoses), /Mmove|SECRET|login@example/);
  }
});

test('JMAP live polling uses the union and gives simultaneous membership one key and uncertain ordering', async () => {
  let calls = 0;
  const past = Date.now() - 5_000;
  const client = {
    accountId: 'u123',
    async mailboxes() { return { boxes }; },
    async call(method, args) {
      calls++;
      if (method === 'Email/queryChanges') {
        assert.deepEqual(args.filter, { operator: 'OR', conditions: [{ inMailbox: 'a' }, { inMailbox: 't' }] });
        return { oldQueryState: 'old', newQueryState: 'next', total: 2, removed: [], added: [{ id: 'Mboth', index: 1 }] };
      }
      if (method === 'Email/get') return { list: [{ id: 'Mboth', mailboxIds: { a: true, t: true },
        receivedAt: new Date(past).toISOString() }], notFound: [] };
      assert.equal(method, 'Email/query');
      return { queryState: 'next' };
    },
  };
  const result = await completionPoll(client, { accountId: 'u123', cursor: { archive: 'a', trash: 't', state: 'old' },
    previousStartedAt: past }, undefined, assert.fail);
  assert.equal(calls, 3);
  assert.deepEqual(result.added, [{ key: completionKey('u123', 'Mboth'), role: 'unknown' }]);
});

function socketFixture({ n = 4150, change = false, omit = false, wrong = false } = {}) {
  let examinations = 0;
  return () => {
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) {
      const [tag, ...request] = chunk.toString().trimEnd().split(' ');
      const wire = request.join(' ');
      let lines = [];
      let completion = 'OK';
      if (wire === 'CAPABILITY') lines = ['* CAPABILITY IMAP4rev1 OBJECTID SAVEDATE SPECIAL-USE CONDSTORE'];
      else if (wire === 'LIST (SPECIAL-USE) "" "*"') lines = ['* LIST (\\Archive) "/" "Archive"', '* LIST (\\Trash) "/" "Trash"'];
      else if (wire === 'EXAMINE "Trash" (CONDSTORE)') {
        examinations++;
        lines = [`* ${n} EXISTS`, '* OK [UIDVALIDITY 9]', `* OK [UIDNEXT ${n + 100}]`,
          `* OK [HIGHESTMODSEQ ${change ? examinations : 1}]`, `* OK [MAILBOXID (${wrong ? 'a' : 't'})]`];
        completion = 'OK [READ-ONLY]';
      } else if (wire.startsWith('FETCH ')) {
        const match = /^FETCH (\d+):(\d+) \(UID EMAILID SAVEDATE INTERNALDATE FLAGS\)$/.exec(wire);
        assert.ok(match);
        const start = Number(match[1]), end = Number(match[2]);
        assert.ok(end - start < 100 && end <= n);
        for (let i = start; i <= end; i++) {
          if (omit && i === 3) continue;
          lines.push(`* ${i} FETCH (UID ${i + 10} EMAILID (M${i === 2 ? 1 : i}) SAVEDATE " 1-Dec-2024 16:00:00 +0000" INTERNALDATE " 1-Dec-2024 10:00:00 +0000" FLAGS (${i === 3 ? '\\Deleted' : ''}))`);
        }
      } else assert.ok(wire.startsWith('LOGIN '));
      socket.push([...lines, tag + ' ' + completion].join('\r\n') + '\r\n');
      done();
    } });
    socket.push('* OK synthetic\r\n');
    return socket;
  };
}

test('historical metadata scan pages thousands of read-only copies and bounds failures', async () => {
  const input = { ...imap, mailboxId: 't' };
  const output = await scanCompletionCopies(input, 'trash', socketFixture());
  assert.equal(output.copies.size, 4148);
  assert.equal(output.copies.get('M1').length, 2);
  assert.equal(output.deleted, 1);
  for (const [options, category] of [[{ change: true }, 'mailbox_changed'], [{ omit: true }, 'incomplete_fetch'],
    [{ wrong: true }, 'mailbox_mismatch'], [{ n: 50_001 }, 'coverage_limit']]) {
    await assert.rejects(scanCompletionCopies(input, 'trash', socketFixture(options)), error => archiveDateFailure(error).category === category);
  }
});

test('a background scan deduplicates starts and pages only a finalized snapshot', async () => {
  const { completionHistoryJobs } = await import('../inbox-zero-completion.ts');
  const jobs = completionHistoryJobs();
  let finish;
  const start = jobs.start('same-account-range', () => new Promise(resolve => { finish = resolve; }));
  assert.deepEqual(jobs.start('same-account-range', assert.fail), start);
  assert.deepEqual(jobs.start('other-range', assert.fail), { status: 'unavailable', reason: 'changed' });
  assert.deepEqual(jobs.page(start.job, 0), { status: 'running' });
  await new Promise(resolve => setImmediate(resolve));
  const entries = Array.from({ length: 1001 }, (_, i) => [completionKey('u123', String(i)), archiveAt, 'archive']);
  finish({ status: 'verified', checkedAt: trashAt, copies: 1001, distinct: 1001, usable: 1001, ambiguous: 0, missing: 0, entries });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(jobs.page(start.job, 0).entries.length, 1000);
  assert.deepEqual(jobs.page(start.job, 1000).entries, entries.slice(1000));
  assert.equal(jobs.page(start.job, 1002).status, 'unavailable');
  await jobs.cancel(start.job);
  assert.equal(jobs.page(start.job, 0).status, 'unavailable');
});
