import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccounting } from '../accounting.ts';
import { diagnostic, feedback } from '../diagnostic.ts';
import { KEY, OTHER, TENANT, world } from './support.ts';
import { CAFE, CATEGORY, CONTACT, NEW_BILL, OPTION, acmeBill, acmeTotals, fakeXero } from './fake-xero.ts';

test('creates the Acme bill directly AUTHORISED with resolved tracking and verifies the full read-back', async () => {
  const x = fakeXero();
  const result = await x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, { expectedTotals: acmeTotals });
  assert.equal(result.invoice.Status, 'AUTHORISED'); assert.equal(result.verification.status, 'AUTHORISED');
  assert.deepEqual(result.verification.computedTotals, acmeTotals); assert.deepEqual(result.verification.duplicateCheck.candidates, []);
  assert.match(result.notice, /does not record a payment or reconcile/);
  const [write] = x.writes(); assert.equal(x.writes().length, 1);
  const sent = JSON.parse(write!.init.body as string).Invoices[0];
  assert.equal(sent.Status, 'AUTHORISED'); assert.deepEqual(sent.LineItems[0].Tracking, [{ TrackingCategoryID: CATEGORY, TrackingOptionID: OPTION }]);
  assert.equal((write!.init.headers as Record<string, string>)['Idempotency-Key'], KEY);
  assert.ok(x.calls.every(c => c.init.method !== 'GET' || /\/(Contacts|Accounts|TaxRates|TrackingCategories|Invoices)/.test(c.url.pathname)));
});

test('a no-tax meal bill can be created and draft creation remains the default', async () => {
  const x = fakeXero();
  const cafe = { Type: 'ACCPAY' as const, Contact: { ContactID: CAFE }, Date: '2026-12-02', CurrencyCode: 'CAD', LineAmountTypes: 'NoTax' as const,
    LineItems: [{ Description: 'Business meal', Quantity: 1, UnitAmount: 17.03, AccountCode: '5055', TaxType: 'NONE' }] };
  const draft = await x.accounting.createInvoice(TENANT, cafe, KEY);
  assert.equal(draft.invoice.Status, 'DRAFT'); assert.equal(draft.invoice.Total, 17.03);
  const y = fakeXero();
  const approved = await y.accounting.createInvoice(TENANT, { ...cafe, Status: 'AUTHORISED' }, KEY, undefined, { expectedTotals: { TotalTax: 0, Total: 17.03 } });
  assert.equal(approved.invoice.Status, 'AUTHORISED'); assert.equal(approved.invoice.TotalTax, 0);
});

test('unauthorized statuses and incomplete AUTHORISED requests are refused before any write', async () => {
  const x = fakeXero();
  for (const [fields, options, pattern] of [
    [acmeBill({ Status: 'SUBMITTED' }), { expectedTotals: acmeTotals }, /DRAFT, or as AUTHORISED/],
    [acmeBill({ Status: 'VOIDED' }), { expectedTotals: acmeTotals }, /DRAFT, or as AUTHORISED/],
    [acmeBill(), {}, /expectedTotals/],
    [acmeBill({ LineItems: [{ Description: 'x', UnitAmount: 100, AccountCode: '5160' }] }), { expectedTotals: acmeTotals }, /AccountCode, TaxType and UnitAmount/],
  ] as const) await assert.rejects(x.accounting.createInvoice(TENANT, fields, KEY, undefined, options), pattern);
  assert.equal(x.writes().length, 0);
});

test('missing or archived contacts, inactive coding, unknown tax and tracking are refused before any write', async () => {
  const x = fakeXero(), ok = { expectedTotals: acmeTotals };
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ Contact: { ContactID: OTHER } }), KEY, undefined, ok), /contact was not found/);
  x.state.contacts[0]!.ContactStatus = 'ARCHIVED';
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, ok), /contact was not found/);
  x.state.contacts[0]!.ContactStatus = 'ACTIVE';
  const line = acmeBill().LineItems![0]!;
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ LineItems: [{ ...line, AccountCode: '9999' }] }), KEY, undefined, ok), /9999 is not an active non-bank/);
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ LineItems: [{ ...line, AccountCode: '090' }] }), KEY, undefined, ok), /090 is not an active non-bank/);
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ LineItems: [{ ...line, TaxType: 'OUTPUT' }] }), KEY, undefined, ok), /Tax type OUTPUT/);
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ Type: 'ACCREC' }), KEY, undefined, ok), /active revenue tax rate/);
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill({ LineItems: [{ ...line, Tracking: [{ Name: 'Consulting', Option: 'Gadgets' }] }] }), KEY, undefined, ok), /tracking category or option/);
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, { expectedTotals: { TotalTax: 5, Total: 106 } }), /differs from the evidence totals/);
  assert.equal(x.writes().length, 0);
});

test('the wrong organisation is refused without contacting Xero', async () => {
  const x = fakeXero();
  await assert.rejects(x.accounting.createInvoice(OTHER, acmeBill(), KEY, undefined, { expectedTotals: acmeTotals }), /explicitly connected Xero organisation/);
  assert.equal(x.calls.length, 0);
});

test('duplicate candidates block creation until each one is explicitly reviewed', async () => {
  const x = fakeXero(), existing = 'abababab-abab-4bab-8bab-abababababab';
  x.state.invoices.push({ InvoiceID: existing, Type: 'ACCPAY', Status: 'DRAFT', Total: 105, CurrencyCode: 'CAD', DateString: '2026-11-28T00:00:00', Contact: { ContactID: CONTACT } },
    { InvoiceID: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd', Type: 'ACCPAY', Status: 'DELETED', Total: 105, CurrencyCode: 'CAD', DateString: '2026-11-28T00:00:00' });
  await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, { expectedTotals: acmeTotals }), error => {
    assert.match(feedback(error), new RegExp(`Possible duplicate found: ${existing} \\(DRAFT, 105 CAD, 2026-11-28\\)`)); assert.doesNotMatch(feedback(error), /cdcdcdcd/); return true;
  });
  assert.equal(x.writes().length, 0);
  const where = x.calls.find(c => c.url.pathname.endsWith('/Invoices'))!.url.searchParams.get('where')!;
  assert.match(where, /Contact\.ContactID==Guid\("6666/); assert.match(where, /Date>=DateTime\(2026,10,17\) AND Date<=DateTime\(2027,01,15\)/);
  const result = await x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, { expectedTotals: acmeTotals, reviewedDuplicateIds: [existing] });
  assert.equal(result.invoice.InvoiceID, NEW_BILL); assert.equal(x.writes().length, 1);
});

test('a read-back that differs reports the created ID and fields without claiming success or retrying', async () => {
  for (const [tamper, field] of [[(i: Record<string, unknown>) => { (i.LineItems as Record<string, unknown>[])[0]!.TaxType = 'NONE'; }, 'line 1 tax type'],
    [(i: Record<string, unknown>) => { i.Status = 'DRAFT'; }, 'status'], [(i: Record<string, unknown>) => { i.Total = 104; }, 'totals'],
    [(i: Record<string, unknown>) => { (i.LineItems as Record<string, unknown>[])[0]!.Tracking = []; }, 'line 1 tracking'],
    [(i: Record<string, unknown>) => { i.Reference = 'OTHER'; }, 'reference'], [(i: Record<string, unknown>) => { i.DateString = '2026-12-02T00:00:00'; }, 'date']] as const) {
    const x = fakeXero(); x.state.tamper = tamper;
    await assert.rejects(x.accounting.createInvoice(TENANT, acmeBill(), KEY, undefined, { expectedTotals: acmeTotals }), error => {
      assert.match(feedback(error), new RegExp(`created ${NEW_BILL}.*differs in: .*${field}`)); assert.match(feedback(error), /do not create a replacement or retry/);
      assert.equal(diagnostic(error, 'tool_call'), 'Xero invoice_verification verification'); return true;
    });
    assert.equal(x.writes().length, 1);
  }
});

test('Xero calls for one organisation never exceed four in flight', async () => {
  const w = world(); w.seed(); let active = 0, peak = 0;
  w.setHandler(async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; return Response.json({ Accounts: [] }); });
  const accounting = createAccounting({ connection: w.connection, fetcher: w.fetcher, signal: w.controller.signal });
  await Promise.all(Array.from({ length: 12 }, () => accounting.read(TENANT, '/Accounts')));
  assert.equal(peak, 4); assert.equal(w.calls.length, 12);
  const aborted = AbortSignal.abort();
  w.setHandler(async () => { await new Promise(r => setTimeout(r, 20)); return Response.json({ Accounts: [] }); });
  const busy = Array.from({ length: 4 }, () => accounting.read(TENANT, '/Accounts'));
  await assert.rejects(accounting.read(TENANT, '/Accounts', {}, aborted), /cancelled while waiting|No request was sent|abort/i);
  await Promise.all(busy); assert.equal(w.calls.length, 16);
});
