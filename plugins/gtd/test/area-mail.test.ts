import test from 'node:test';
import assert from 'node:assert/strict';
import { areaMailBudget, areaNoteBudget, lookupAreaCorrespondence, uniqueConversations, type MailStatus } from '../core/correspondence.ts';

const signal = new AbortController().signal;
const gmail = (id: number) => ({ title: 'Topic', url: `https://mail.google.com/mail/?authuser=one%40example.com#all/${id.toString(16)}` });
const fastmail = { title: 'Topic', url: 'https://app.fastmail.com/mail/Archive/S_anchor?u=1234abcd' };
const fastmailPair = { title: 'Re: Topic', url: 'https://app.fastmail.com/mail/Sent/T_one.S_reply?u=1234abcd' };
const ok = (unread: number) => ({ status: 'ok' as const, unread, sender: null, latestAt: null });

test('unread wins over unknown, and only complete zero or empty is clear', async () => {
  const notes = new Map([
    ['mixed', [fastmail, gmail(1)]],
    ['unavailable', [gmail(2), gmail(3)]],
    ['empty', []],
    ['clear', [gmail(3)]],
    ['fastmail', [fastmail, fastmailPair]],
    ['wrong-account', [{ ...fastmail, url: fastmail.url.replace('1234abcd', '2234abcd') }]],
  ]);
  const lookedUp: string[] = [];
  const projects = [...[...notes].map(([id, links]) => ({ id, links })), { id: 'unknown', links: undefined }];
  const states = await lookupAreaCorrespondence(projects, async url => {
    lookedUp.push(url);
    if (url === gmail(2).url) return { status: 'unavailable' };
    if (url.endsWith('2234abcd')) return { status: 'account_mismatch' };
    return ok(url === fastmail.url || url === fastmailPair.url ? 2 : 0);
  }, signal);
  assert.deepEqual(states.map(row => row.state), ['unread', 'incomplete', 'clear', 'clear', 'unread', 'incomplete', 'incomplete']);
  assert.deepEqual(lookedUp, [fastmail.url, gmail(1).url, gmail(2).url, gmail(3).url, fastmailPair.url, fastmail.url.replace('1234abcd', '2234abcd')]);
});

test('verified Fastmail duplicates keep the first saved title and href in order', () => {
  const other = { title: 'Distinct conversation', url: fastmail.url.replace('S_anchor', 'S_other') };
  const unresolved = { title: 'Unresolved', url: fastmail.url.replace('S_anchor', 'S_gone') };
  const links = [fastmail, gmail(1), fastmailPair, other, unresolved];
  const status = new Map<string, MailStatus>([
    [fastmail.url, { ...ok(2), threadKey: 'a'.repeat(64) }],
    [fastmailPair.url, { ...ok(2), threadKey: 'a'.repeat(64) }],
    [other.url, { ...ok(2), threadKey: 'b'.repeat(64) }],
    [unresolved.url, { status: 'not_found' }],
    [gmail(1).url, ok(2)],
  ]);
  assert.deepEqual(uniqueConversations(links, status), [fastmail, gmail(1), other, unresolved]);
  assert.deepEqual(uniqueConversations(links, new Map()), links);
});

test('skips remaining Projects and lookups when budgets are reached', async () => {
  const projectIds = Array.from({ length: areaNoteBudget + 4 }, (_, i) => String(i));
  let calls = 0;
  const rows = await lookupAreaCorrespondence(projectIds.map(id => ({ id, links: [gmail(Number(id) * 2), gmail(Number(id) * 2 + 1)] })),
    async () => { calls++; return ok(0); }, signal);
  assert.equal(calls, areaMailBudget);
  assert.deepEqual(rows.map(row => row.id), projectIds.slice(0, areaNoteBudget));
  assert.deepEqual(rows.map(row => row.state), [
    ...Array(areaMailBudget / 2).fill('clear'), ...Array(areaNoteBudget - areaMailBudget / 2).fill('incomplete'),
  ]);
});
