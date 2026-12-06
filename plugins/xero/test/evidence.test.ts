import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createEvidence, createCandidateLookup, emailEvidenceInput, statementSupportInput, candidateInput } from '../evidence.ts';
import { extractPdfText, renderEvidence } from '../evidence-pdf.ts';
import { parseCapture, type CaptureStore, type StoredCapture } from '../bank-rec.ts';
import { saveDownload } from '../file-transfer.ts';
import { diagnostic, feedback } from '../diagnostic.ts';
import { KEY, OTHER, TENANT } from './support.ts';
import { BANK, CAFE, CONTACT, NEW_BILL, fakeXero } from './fake-xero.ts';

const CAFE_BILL = 'cafecafe-cafe-4afe-8afe-cafecafecafe', SALES = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const NOW = Date.parse('2026-12-06T18:00:00Z');
function captureStore() {
  const json = JSON.stringify({ format: 'xero-bank-rec-capture', version: 2, tenantId: TENANT, capturedAt: '2026-12-05T17:00:00Z', coverage: { visibleOnly: true, complete: false },
    account: { AccountID: BANK, Name: 'Example CAD Operating', CurrencyCode: 'CAD', Code: '090' }, url: `https://go.xero.com/BankRec/BankRec.aspx?accountId=${BANK}`,
    lines: [{ date: '1 Dec 2026', payee: 'Acme Workshop', spent: '105.00', received: null, reference: 'CARD 1234', text: '1 Dec 2026 Acme Workshop Spent 105.00' },
      { date: '2 Dec 2026', payee: 'Corner Cafe', spent: '17.03', received: null, reference: null, text: '2 Dec 2026 Corner Cafe Spent 17.03' },
      { date: '3 Dec 2026', payee: 'Client Payment', spent: null, received: '500.00', reference: 'INV-1', text: '3 Dec 2026 Client Payment Received 500.00' }] });
  const capture = parseCapture(json, TENANT, NOW), id = 'a'.repeat(64);
  const stored: StoredCapture = { summary: { id, tenantId: TENANT, accountId: BANK, accountName: 'Example CAD Operating', currency: 'CAD', capturedAt: capture.capturedAt, importedAt: '2026-12-05T17:05:00.000Z', lineCount: 3 },
    capture, verifiedAccount: { AccountID: BANK, Name: 'Example CAD Operating', CurrencyCode: 'CAD', Code: '090' } };
  const store: CaptureStore = { get: (tenant, key) => tenant === TENANT && key === id ? stored : null, put: v => v, list: () => ({ captures: [], total: 0 }), remove: () => false };
  return { store, id };
}
async function setup() {
  const x = fakeXero(), root = await mkdtemp(join(tmpdir(), 'xero-evidence-')), { store, id } = captureStore();
  x.state.invoices.push({ InvoiceID: NEW_BILL, Type: 'ACCPAY', Status: 'AUTHORISED', Total: 105, TotalTax: 5, CurrencyCode: 'CAD', Contact: { ContactID: CONTACT, Name: 'Acme Workshop' }, Reference: 'ACME-1001' },
    { InvoiceID: CAFE_BILL, Type: 'ACCPAY', Status: 'AUTHORISED', Total: 17.03, TotalTax: 0, CurrencyCode: 'CAD', Contact: { ContactID: CAFE, Name: 'Corner Cafe' } },
    { InvoiceID: SALES, Type: 'ACCREC', Status: 'AUTHORISED', Total: 105, TotalTax: 5, CurrencyCode: 'CAD', Contact: { ContactID: CONTACT, Name: 'Acme Workshop' } });
  const evidence = createEvidence({ accounting: x.accounting, connection: x.connection, captures: store, clock: () => NOW,
    async save(bytes, name, signal) { const saved = await saveDownload(root, 'thread-fixture', name, 'application/pdf', bytes, signal); return { ...saved, filePath: join(root, saved.source.path) }; } });
  const lookup = createCandidateLookup({ accounting: x.accounting, connection: x.connection, captures: store });
  return { x, root, captureId: id, evidence, lookup, signal: new AbortController().signal, files: async () => (await readdir(root, { recursive: true })).filter(f => f.endsWith('.pdf')), close: () => rm(root, { recursive: true, force: true }) };
}
const email = (overrides: Record<string, unknown> = {}) => emailEvidenceInput.parse({ tenantId: TENANT,
  source: { provider: 'fastmail', account: 'books@example.test', emailId: 'M-acme-1001', readTool: 'fastmail_read_email' },
  from: 'Acme Workshop <billing@acme.example>', to: 'books@example.test', date: '2026-12-01 09:14 -0800', subject: 'Your Acme Workshop receipt ACME-1001',
  messageId: '<receipt-1001@acme.example>', bodyCoverage: 'complete_message_text',
  bodyText: 'Thank you for your purchase.\n\nWorkshop consulting      CAD 100.00\nGST (5%)                 CAD 5.00\nTotal                    CAD 105.00\n\nReceipt ACME-1001',
  receiptTotal: { amount: 105, currency: 'CAD' }, invoiceId: NEW_BILL, idempotencyKey: KEY, ...overrides });

test('email receipt copy is labelled, verified, saved and filed on the exact bill', async () => {
  const s = await setup();
  try {
    const result = await s.evidence.email(email(), s.signal);
    assert.equal(result.uploaded, true); assert.match(result.attachment!.verified, /name and byte length verified/);
    assert.equal(result.saved.name, 'Email receipt 2026-12-01 acme-example.pdf'); assert.equal(result.rendered.replacedCharacters, 0);
    const bytes = await readFile(result.saved.filePath);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), result.saved.sha256);
    const upload = s.x.writes().at(-1)!; assert.equal(upload.url.searchParams.get('IncludeOnline'), 'false'); assert.equal((upload.init.body as Uint8Array).byteLength, bytes.length);
    const text = (await extractPdfText(bytes)).pages.map(p => p.text).join('\n').replace(/\s+/g, ' ');
    for (const expected of ['COPY OF EMAIL RECEIPT', 'not the original message file', 'fastmail message M-acme-1001', 'fastmail_read_email', 'billing@acme.example',
      '<receipt-1001@acme.example>', 'Your Acme Workshop receipt ACME-1001', 'CAD 105.00', 'Example organisation', NEW_BILL, 'complete readable message text']) assert.ok(text.includes(expected), expected);
    assert.equal(s.x.writes().length, 1);
  } finally { await s.close(); }
});

test('email evidence refuses wrong organisation, non-bills, mismatched totals, repeated names and oversize text before saving anything', async () => {
  const s = await setup();
  try {
    await assert.rejects(s.evidence.email(email({ tenantId: OTHER }), s.signal), /explicitly connected Xero organisation/);
    await assert.rejects(s.evidence.email(email({ invoiceId: SALES }), s.signal), /supplier bills \(ACCPAY\) only/);
    await assert.rejects(s.evidence.email(email({ receiptTotal: { amount: 104, currency: 'CAD' } }), s.signal), /differs from the bill/);
    await assert.rejects(s.evidence.email(email({ receiptTotal: { amount: 105, currency: 'USD' } }), s.signal), /differs from the bill/);
    await assert.rejects(s.evidence.email(email({ bodyText: 'Receipt line.\n'.repeat(9_000) }), s.signal), /exceed 40 pages/);
    assert.throws(() => email({ bodyText: 'x'.repeat(150_001) }));
    assert.throws(() => email({ idempotencyKey: undefined }), /idempotencyKey/);
    assert.throws(() => email({ messageId: 'no-brackets@example' }));
    assert.throws(() => email({ fileName: '../escape.pdf' }));
    assert.deepEqual(await s.files(), []); assert.equal(s.x.writes().length, 0);
    await s.evidence.email(email(), s.signal);
    await assert.rejects(s.evidence.email(email({ idempotencyKey: '12345678-1234-4234-8234-123456789012' }), s.signal), /already has an attachment named/);
    assert.equal(s.x.writes().length, 1);
  } finally { await s.close(); }
});

test('email copy without a bill is saved locally only; characters the font cannot encode are counted and labelled', async () => {
  const s = await setup();
  try {
    const result = await s.evidence.email(email({ invoiceId: undefined, idempotencyKey: undefined, bodyText: 'Total CAD 105.00 — merci, café. 東京' }), s.signal);
    assert.equal(result.uploaded, false); assert.equal(result.rendered.replacedCharacters, 2); assert.equal(s.x.writes().length, 0);
    const rfc = await s.evidence.email(email({ invoiceId: undefined, idempotencyKey: undefined, date: 'Tue, 1 Dec 2026 17:14:00 +0000' }), s.signal);
    assert.equal(rfc.saved.name, 'Email receipt 2026-12-01 acme-example.pdf');
    const text = (await extractPdfText(await readFile(result.saved.filePath))).pages[0]!.text;
    assert.match(text, /merci, café\. \?\?/);
  } finally { await s.close(); }
});

test('an upload failure keeps the verified local copy, reports it, and keeps private content out of diagnostics', async () => {
  const s = await setup();
  try {
    s.x.state.failUpload = true;
    await assert.rejects(s.evidence.email(email(), s.signal), error => {
      assert.match(feedback(error), /may have been applied|may already|did not confirm/i); assert.match(feedback(error), /verified local PDF remains at .*Email receipt 2026-12-01/);
      assert.doesNotMatch(feedback(error) + diagnostic(error, 'tool_call'), /SECRET|PRIVATE_CONTENT|acme\.example/);
      assert.equal(diagnostic(error, 'tool_call'), 'Xero accounting_write transport'); return true;
    });
    assert.equal((await s.files()).length, 1); assert.equal(s.x.writes().length, 1);
  } finally { await s.close(); }
});

test('statement-line support for the Corner Cafe meal is labelled and filed on a no-tax bill', async () => {
  const s = await setup();
  try {
    const input = statementSupportInput.parse({ tenantId: TENANT, captureId: s.captureId, position: 2, businessPurpose: 'Business meal', purposeConfirmedByUser: true, invoiceId: CAFE_BILL, idempotencyKey: KEY });
    const result = await s.evidence.statement(input, s.signal);
    assert.equal(result.uploaded, true); assert.equal(result.saved.name, 'Statement line support 2026-12-02 Corner-Cafe.pdf'); assert.ok(!('warning' in result));
    const text = (await extractPdfText(await readFile(result.saved.filePath))).pages.map(p => p.text).join('\n').replace(/\s+/g, ' ');
    for (const expected of ['STATEMENT-LINE SUPPORT', 'Statement evidence only.', 'No itemized receipt is available', 'No input tax credit is claimed', 'Corner Cafe', '2 Dec 2026 (2026-12-02)',
      'Example CAD Operating (090)', 'CAD 17.03', 'Business meal', 'confirmed by the user', s.captureId, 'not a statement issued by the bank', '2026-12-05T17:00:00.000Z']) assert.ok(text.includes(expected), expected);
  } finally { await s.close(); }
});

test('statement support refuses received lines, unknown rows, other organisations, mismatched bills and unconfirmed purposes', async () => {
  const s = await setup();
  try {
    const base = { tenantId: TENANT, captureId: s.captureId, position: 2, businessPurpose: 'Business meal', purposeConfirmedByUser: true, invoiceId: CAFE_BILL, idempotencyKey: KEY };
    await assert.rejects(s.evidence.statement(statementSupportInput.parse({ ...base, position: 3 }), s.signal), /spent lines only/);
    await assert.rejects(s.evidence.statement(statementSupportInput.parse({ ...base, position: 9 }), s.signal), /row position is not in the capture/);
    await assert.rejects(s.evidence.statement(statementSupportInput.parse({ ...base, captureId: 'b'.repeat(64) }), s.signal), /Capture not found/);
    await assert.rejects(s.evidence.statement(statementSupportInput.parse({ ...base, tenantId: OTHER }), s.signal), /explicitly connected/);
    await assert.rejects(s.evidence.statement(statementSupportInput.parse({ ...base, invoiceId: NEW_BILL }), s.signal), /differs from the statement line/);
    assert.throws(() => statementSupportInput.parse({ ...base, purposeConfirmedByUser: false }));
    assert.deepEqual(await s.files(), []); assert.equal(s.x.writes().length, 0);
    const taxed = await s.evidence.statement(statementSupportInput.parse({ ...base, position: 1, invoiceId: NEW_BILL, businessPurpose: 'Workshop' }), s.signal);
    assert.match(String((taxed as { warning?: string }).warning), /records tax but only statement evidence/);
  } finally { await s.close(); }
});

test('candidate lookup finds nothing for the new Acme line and says the result is not a complete inventory', async () => {
  const s = await setup();
  try {
    s.x.state.invoices.length = 0;
    const result = await s.lookup(candidateInput.parse({ tenantId: TENANT, captureId: s.captureId, position: 1 }), s.signal);
    assert.deepEqual(result.statementLine, { bankAccountId: BANK, date: '2026-12-01', amount: 105, currency: 'CAD', direction: 'spent', payee: 'Acme Workshop', reference: 'CARD 1234', source: `capture ${s.captureId} row 1` });
    assert.deepEqual(result.candidates, { bankTransactions: [], bills: [], payments: [] });
    assert.match(result.notice, /not a complete inventory/); assert.equal(result.coverage.bills!.complete, true);
    assert.equal(s.x.writes().length, 0);
    const where = s.x.calls.filter(c => c.url.pathname.endsWith('/Invoices'))[0]!.url.searchParams;
    assert.match(where.get('where')!, /Type=="ACCPAY" AND Date>=DateTime\(2026,10,17\) AND Date<=DateTime\(2026,12,08\)/); assert.equal(where.get('summaryOnly'), 'true');
  } finally { await s.close(); }
});

test('candidate lookup returns matching bank transactions, bills of any status and payments on the same account, sequentially', async () => {
  const s = await setup();
  try {
    s.x.state.invoices.push({ InvoiceID: 'dededede-dede-4ede-8ede-dededededede', Type: 'ACCPAY', Status: 'VOIDED', Total: 105, CurrencyCode: 'CAD', DateString: '2026-11-30T00:00:00' },
      { InvoiceID: 'fefefefe-fefe-4efe-8efe-fefefefefefe', Type: 'ACCPAY', Status: 'PAID', Total: 105, CurrencyCode: 'USD' });
    s.x.state.bankTransactions.push({ BankTransactionID: '10101010-1010-4010-8010-101010101010', Type: 'SPEND', Status: 'AUTHORISED', Total: 105, CurrencyCode: 'CAD', DateString: '2026-12-01T00:00:00', IsReconciled: false },
      { BankTransactionID: '20202020-2020-4020-8020-202020202020', Type: 'RECEIVE', Total: 105 });
    s.x.state.payments.push({ PaymentID: '30303030-3030-4030-8030-303030303030', Amount: 105, Account: { AccountID: BANK }, Invoice: { InvoiceID: NEW_BILL, Type: 'ACCPAY', Contact: { Name: 'Acme Workshop' } } },
      { PaymentID: '40404040-4040-4040-8040-404040404040', Amount: 105, Account: { AccountID: OTHER } });
    const result = await s.lookup(candidateInput.parse({ tenantId: TENANT, bankAccountId: BANK, date: '2026-12-01', amount: 105, currency: 'CAD', direction: 'spent' }), s.signal);
    assert.deepEqual(s.x.calls.map(c => c.url.pathname.split('/').pop()), [BANK, 'BankTransactions', 'Invoices', 'Payments']);
    assert.deepEqual(result.candidates.bankTransactions.map(r => r.BankTransactionID), ['10101010-1010-4010-8010-101010101010']);
    assert.deepEqual(result.candidates.bills!.map(r => r.Status).sort(), ['AUTHORISED', 'VOIDED']);
    assert.deepEqual(result.candidates.payments.map(r => r.PaymentID), ['30303030-3030-4030-8030-303030303030']);
    assert.equal(result.candidates.payments[0]!.Invoice.Contact, 'Acme Workshop');
  } finally { await s.close(); }
});

test('candidate lookup refuses unknown or non-bank accounts, mismatched currency, other organisations and ambiguous input', async () => {
  const s = await setup();
  try {
    const line = { tenantId: TENANT, bankAccountId: BANK, date: '2026-12-01', amount: 105, currency: 'CAD', direction: 'spent' };
    await assert.rejects(s.lookup(candidateInput.parse({ ...line, bankAccountId: CAFE }), s.signal), /bank account was not found/);
    await assert.rejects(s.lookup(candidateInput.parse({ ...line, bankAccountId: '12121212-1212-4212-8212-121212121212' }), s.signal), /bank account was not found/);
    await assert.rejects(s.lookup(candidateInput.parse({ ...line, currency: 'USD' }), s.signal), /differs from the bank account currency/);
    await assert.rejects(s.lookup(candidateInput.parse({ ...line, tenantId: OTHER }), s.signal), /explicitly connected/);
    assert.throws(() => candidateInput.parse({ ...line, captureId: s.captureId, position: 1 }));
    assert.throws(() => candidateInput.parse({ tenantId: TENANT, bankAccountId: BANK }));
  } finally { await s.close(); }
});

test('text extraction reads generated PDFs, bounds output and rejects non-PDF bytes', async () => {
  const doc = await renderEvidence({ title: 'T', notice: ['N'], sections: [], body: { heading: 'B', text: 'Line\n'.repeat(400) }, footer: 'F', metadata: { title: 't', subject: 's', keywords: [] }, createdAt: new Date(NOW) });
  const full = await extractPdfText(doc.bytes); assert.ok(full.totalPages > 1); assert.equal(full.truncated, false); assert.equal(full.textFound, true);
  const bounded = await extractPdfText(doc.bytes, { maxPages: 1, maxChars: 1000 }); assert.equal(bounded.pages.length, 1); assert.equal(bounded.truncated, true); assert.ok(bounded.pages[0]!.text.length <= 1000);
  await assert.rejects(extractPdfText(Buffer.from('%PDF-SECRET not really')), error => { assert.doesNotMatch(feedback(error), /SECRET/); return true; });
});
