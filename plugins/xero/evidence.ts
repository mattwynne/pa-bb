import { z } from 'zod';
import { XeroError } from './diagnostic.ts';
import { fileName as plainFileName } from './file-transfer.ts';
import { paymentDate, type createAccounting } from './accounting.ts';
import { captureId, type CaptureStore } from './bank-rec.ts';
import type { Connection } from './connection.ts';
import { renderEvidence, verifyRendered, type EvidenceDocument } from './evidence-pdf.ts';
import { attachment } from './attachment.ts';

type Accounting = ReturnType<typeof createAccounting>;
type Rec = Record<string, unknown>;
export type SavedEvidence = { source: { host: string; threadId: string; path: string }; name: string; mimeType: string; sizeBytes: number; sha256: string; filePath: string };
export type SaveEvidence = (bytes: Buffer, name: string, signal: AbortSignal) => Promise<SavedEvidence>;

const id = z.uuid();
const pdfName = z.string().min(5).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9 ._()-]*\.pdf$/, 'Use a plain .pdf filename of letters, numbers, spaces, dots, dashes, underscores or parentheses.');
const attach = { invoiceId: id.optional().describe('Exact existing supplier bill (ACCPAY) to receive the PDF. Omit to save and verify the PDF locally only.'),
  idempotencyKey: z.uuid().optional().describe('Required with invoiceId: a new UUID for this authorized upload.'), fileName: pdfName.optional() };
const needsKey = (value: { invoiceId?: string; idempotencyKey?: string }, ctx: z.RefinementCtx) => {
  if (value.invoiceId && !value.idempotencyKey) ctx.addIssue({ code: 'custom', message: 'Supply a new idempotencyKey with invoiceId.' });
};
export const emailEvidenceInput = z.object({
  tenantId: id,
  source: z.object({
    provider: z.enum(['fastmail', 'gmail', 'msgvault', 'other']),
    account: z.string().trim().min(1).max(320).describe('Mailbox account the message was read from, exactly as the read tool reported it.'),
    emailId: z.string().trim().min(1).max(300).describe('Exact provider message ID used for the read.'),
    readTool: z.string().regex(/^[a-z][a-z0-9_]{1,99}$/).describe('Exact tool used to read the message, such as a Fastmail or Gmail read-message tool.'),
  }).strict(),
  from: z.string().trim().min(1).max(1000), to: z.string().trim().min(1).max(4000), cc: z.string().trim().max(4000).optional(),
  date: z.string().trim().min(1).max(200).describe('Message date as shown by the read tool.'), subject: z.string().max(1000),
  messageId: z.union([z.string().trim().regex(/^<[^<>\s]{1,994}>$/), z.literal('not_available')]).describe('RFC Message-ID header including angle brackets, or "not_available" when the read tool does not expose it.'),
  bodyText: z.string().min(1).max(150_000).describe('The message text exactly as read, without summarising or correcting it.'),
  bodyCoverage: z.enum(['complete_message_text', 'complete_receipt_section']).describe('Whether bodyText is the whole readable message or the complete receipt section of it.'),
  receiptTotal: z.object({ amount: z.number().finite(), currency: z.string().regex(/^[A-Z]{3}$/) }).strict().optional().describe('Receipt total; when given, it must equal the bill total and currency.'),
  ...attach,
}).strict().superRefine(needsKey);
export const statementSupportInput = z.object({
  tenantId: id, captureId, position: z.number().int().min(1).max(2500).describe('Row position from xero_read_bank_rec_capture.'),
  businessPurpose: z.string().trim().min(3).max(500).describe('Business purpose as the user confirmed it.'),
  purposeConfirmedByUser: z.literal(true).describe('Must be true: the user confirmed this purpose for this line.'),
  itemizedReceipt: z.enum(['none_available', 'not_supplied']).default('none_available'),
  ...attach,
}).strict().superRefine(needsKey);
const money = z.number().finite();

function fail(stage: string, message: string): never { throw new XeroError('input', stage, message); }
const slug = (value: string) => value.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'unknown';
const amountOf = (value: string) => Number(value.replace(/,/g, ''));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function captureDate(value: string) {
  const m = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(value); const month = m ? MONTHS.indexOf(m[2]!) : -1;
  if (!m || month < 0) fail('statement_line', 'The captured row date could not be read. Capture the page again.');
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
}

export function createEvidence({ accounting, connection, captures, save, clock = Date.now }: { accounting: Accounting; connection: Connection; captures: CaptureStore; save: SaveEvidence; clock?: () => number }) {
  function organisation(tenantId: string) {
    const tenant = connection.list().find(t => t.tenantId === tenantId);
    if (!tenant || tenant.tenantType !== 'ORGANISATION') fail('evidence_tenant', 'Choose a connected organisation from xero_list_tenants. No file was saved or uploaded.');
    return tenant.tenantName;
  }
  /** Reads the exact bill and its attachments before any file is written. */
  async function targetBill(tenantId: string, invoiceId: string, name: string, signal: AbortSignal) {
    const bill = await accounting.readInvoice(tenantId, invoiceId, signal);
    if (bill.Type !== 'ACCPAY') fail('evidence_target', 'This helper files evidence on supplier bills (ACCPAY) only. No file was saved or uploaded.');
    if (['DELETED', 'VOIDED'].includes(String(bill.Status))) fail('evidence_target', 'The bill is deleted or voided. No file was saved or uploaded.');
    const listing = z.object({ Attachments: z.array(z.object({ FileName: z.string() }).passthrough()) }).safeParse(await accounting.read(tenantId, `/Invoices/${invoiceId}/Attachments`, {}, signal));
    if (!listing.success) throw new XeroError('response_invalid', 'evidence_target', 'The bill’s existing attachments could not be read. No file was saved or uploaded.');
    if (listing.data.Attachments.some(file => file.FileName.toLowerCase() === name.toLowerCase())) fail('evidence_target', `The bill already has an attachment named ${name}. Inspect it before filing again; choose a different fileName only for different evidence. No file was saved or uploaded.`);
    return { bill, existing: listing.data.Attachments.map(file => file.FileName) };
  }
  async function produce(document: EvidenceDocument, name: string, signal: AbortSignal) {
    const rendered = await renderEvidence(document);
    const verified = await verifyRendered(rendered.bytes, rendered.expected);
    signal.throwIfAborted();
    const saved = await save(rendered.bytes, name, signal);
    return { saved, rendered: { pages: rendered.pageCount, replacedCharacters: rendered.replacedCharacters, readBack: verified.verified } };
  }
  async function upload(tenantId: string, invoiceId: string, saved: SavedEvidence, bytes: Buffer, key: string, signal: AbortSignal) {
    try { return await accounting.attach(tenantId, invoiceId, saved.name, bytes, 'application/pdf', key, signal); }
    catch (error) {
      const e = error instanceof XeroError ? error : new XeroError('unknown', 'evidence_upload', 'The upload outcome is unknown.', true);
      throw new XeroError(e.category, e.stage, `${e.message} The verified local PDF remains at ${saved.filePath}. Inspect the bill’s attachments before uploading it with xero_upload_invoice_attachment.`, e.uncertain, e.status);
    }
  }
  const prepared = () => new Date(clock());
  const stamp = (date: Date) => date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  const billRows = (bill: Rec): [string, string][] => [['Xero bill ID', String(bill.InvoiceID)], ['Supplier', String((bill.Contact as Rec | undefined)?.Name ?? '')],
    ['Bill reference / number', [bill.InvoiceNumber, bill.Reference].filter(Boolean).join(' / ')], ['Bill status when filed', String(bill.Status)],
    ['Bill total', `${String(bill.CurrencyCode)} ${Number(bill.Total).toFixed(2)} (tax ${Number(bill.TotalTax ?? 0).toFixed(2)})`]];

  return {
    async email(input: z.infer<typeof emailEvidenceInput>, signal: AbortSignal) {
      await connection.authorize(input.tenantId); const org = organisation(input.tenantId);
      const parsedDate = Date.parse(input.date);
      const day = /\b(\d{4}-\d{2}-\d{2})\b/.exec(input.date)?.[1] ?? (Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString().slice(0, 10) : 'undated');
      const name = plainFileName(input.fileName ?? `Email receipt ${day} ${slug(input.from.replace(/^.*@/, '').replace(/>.*$/, ''))}.pdf`);
      let bill: Rec | undefined;
      if (input.invoiceId) {
        bill = (await targetBill(input.tenantId, input.invoiceId, name, signal)).bill;
        if (input.receiptTotal && (!money.safeParse(bill.Total).success || Math.abs(Number(bill.Total) - input.receiptTotal.amount) > 0.005 || bill.CurrencyCode !== input.receiptTotal.currency))
          fail('evidence_target', 'The receipt total or currency differs from the bill. Resolve the bill or evidence first. No file was saved or uploaded.');
      }
      const when = prepared();
      const document: EvidenceDocument = {
        title: 'COPY OF EMAIL RECEIPT (evidence copy, not the original message file)',
        notice: [
          `Prepared by the BB Xero plugin on ${stamp(when)} for ${org}.`,
          `Source: ${input.source.provider} message ${input.source.emailId} in mailbox ${input.source.account}, read with the ${input.source.readTool} tool.`,
          'The header fields and text below were supplied from that read and are reproduced as text. Images, formatting, links and attachments are not reproduced.',
          input.bodyCoverage === 'complete_message_text' ? 'Coverage: complete readable message text.' : 'Coverage: the complete receipt section of the message; other message text is omitted.',
        ],
        sections: [{ heading: 'Message headers', rows: [['From', input.from], ['To', input.to], ...(input.cc ? [['Cc', input.cc] as [string, string]] : []), ['Date', input.date], ['Subject', input.subject || '(no subject)'],
          ['Message-ID', input.messageId === 'not_available' ? 'Not available from the read tool' : input.messageId]] },
          ...(bill ? [{ heading: 'Filed on', rows: billRows(bill) }] : [])],
        body: { heading: input.bodyCoverage === 'complete_message_text' ? 'Message text' : 'Receipt section of the message', text: input.bodyText },
        footer: `Email receipt copy | ${input.source.provider} message ${input.source.emailId} | prepared ${stamp(when)}`,
        metadata: { title: `Email receipt copy: ${input.subject}`.slice(0, 300), subject: 'Labelled copy of an email receipt for Xero evidence', keywords: ['email receipt copy', input.source.provider] },
        createdAt: when,
      };
      const out = await produce(document, name, signal);
      if (!input.invoiceId) return { ...out, uploaded: false as const, notice: 'Saved and verified locally only. File it with xero_upload_invoice_attachment or rerun with invoiceId when authorized.' };
      const bytes = await readSaved(out.saved);
      return { ...out, uploaded: true as const, attachment: await upload(input.tenantId, input.invoiceId, out.saved, bytes, input.idempotencyKey!, signal) };
    },
    async statement(input: z.infer<typeof statementSupportInput>, signal: AbortSignal) {
      await connection.authorize(input.tenantId); const org = organisation(input.tenantId);
      const stored = captures.get(input.tenantId, input.captureId);
      if (!stored) fail('statement_line', 'Capture not found for the selected organisation. List its imported snapshots again. No file was saved or uploaded.');
      const line = stored.capture.lines[input.position - 1];
      if (!line) fail('statement_line', 'That row position is not in the capture. Read the capture again and use its position. No file was saved or uploaded.');
      if (line.spent === null) fail('statement_line', 'Statement-line support for supplier bills applies to spent lines only. No file was saved or uploaded.');
      const amount = amountOf(line.spent), currency = stored.summary.currency, date = captureDate(line.date);
      const name = plainFileName(input.fileName ?? `Statement line support ${date} ${slug(line.payee ?? 'payee')}.pdf`);
      let bill: Rec | undefined;
      if (input.invoiceId) {
        bill = (await targetBill(input.tenantId, input.invoiceId, name, signal)).bill;
        if (bill.CurrencyCode !== currency || typeof bill.Total !== 'number' || Math.abs(bill.Total - amount) > 0.005)
          fail('evidence_target', 'The bill total or currency differs from the statement line. Resolve the bill first. No file was saved or uploaded.');
      }
      const noTax = bill !== undefined && Number(bill.TotalTax ?? 0) === 0;
      const when = prepared();
      const account = stored.verifiedAccount;
      const document: EvidenceDocument = {
        title: 'STATEMENT-LINE SUPPORT (not a receipt or tax invoice)',
        notice: [
          'Statement evidence only.',
          input.itemizedReceipt === 'none_available' ? 'No itemized receipt is available for this charge.' : 'No itemized receipt was supplied for this charge.',
          ...(noTax ? ['No input tax credit is claimed on the bill this document supports.'] : bill ? [`The supported bill records tax of ${currency} ${Number(bill.TotalTax).toFixed(2)}; this document is not a tax invoice.`] : []),
          `Prepared by the BB Xero plugin on ${stamp(when)} for ${org} from a user-imported Xero Bank Rec bookmarklet snapshot (visible statement lines only). It is not a statement issued by the bank.`,
        ],
        sections: [
          { heading: 'Statement line', rows: [['Merchant / payee', line.payee ?? '(not shown)'], ['Date', `${line.date} (${date})`], ['Bank account', `${account.Name}${account.Code ? ` (${account.Code})` : ''}`],
            ['Currency', currency], ['Amount spent', `${currency} ${amount.toFixed(2)}`], ['Reference', line.reference ?? '(none shown)'], ['Line text as captured', line.text]] },
          { heading: 'Business purpose', rows: [['Purpose (confirmed by the user in BB)', input.businessPurpose]] },
          { heading: 'Snapshot provenance', rows: [['Capture ID', stored.summary.id], ['Row position', String(input.position)], ['Captured at', stored.summary.capturedAt], ['Imported at', stored.summary.importedAt], ['Coverage', 'Visible rows only; editable browser export']] },
          ...(bill ? [{ heading: 'Filed on', rows: billRows(bill) }] : []),
        ],
        footer: `Statement-line support | capture ${stored.summary.id.slice(0, 12)} row ${input.position} | prepared ${stamp(when)}`,
        metadata: { title: `Statement-line support: ${line.payee ?? 'payee'} ${date}`.slice(0, 300), subject: 'Statement-line support without an itemized receipt', keywords: ['statement evidence only', 'no itemized receipt'] },
        createdAt: when,
      };
      const out = await produce(document, name, signal);
      const warning = bill && !noTax ? 'The bill records tax but only statement evidence is filed. Confirm this follows the organisation’s tax policy.' : undefined;
      if (!input.invoiceId) return { ...out, uploaded: false as const, notice: 'Saved and verified locally only. File it with xero_upload_invoice_attachment or rerun with invoiceId when authorized.' };
      const bytes = await readSaved(out.saved);
      return { ...out, uploaded: true as const, ...(warning ? { warning } : {}), attachment: await upload(input.tenantId, input.invoiceId, out.saved, bytes, input.idempotencyKey!, signal) };
    },
  };
}
// Upload exactly what was saved and verified, not an in-memory copy that could differ.
async function readSaved(saved: SavedEvidence) {
  const file = await attachment(saved.filePath);
  if (file.bytes.length !== saved.sizeBytes) throw new XeroError('verification', 'evidence_save', `The saved PDF changed after verification. Nothing was uploaded. Inspect ${saved.filePath}.`);
  return file.bytes;
}

export const candidateInput = z.object({
  tenantId: id,
  captureId: captureId.optional(), position: z.number().int().min(1).max(2500).optional(),
  bankAccountId: id.optional(), date: z.iso.date().optional(), amount: z.number().positive().finite().optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional(), direction: z.enum(['spent', 'received']).optional(),
  windowDays: z.number().int().min(0).max(60).default(7).describe('Days either side of the statement date for bank transactions and payments.'),
  billWindowDays: z.number().int().min(0).max(120).default(45).describe('Days before the statement date (and windowDays after) for bills or invoices.'),
  contactId: id.optional().describe('Optionally narrow bills/invoices to one contact.'),
}).strict().superRefine((v, ctx) => {
  const fromCapture = v.captureId !== undefined || v.position !== undefined, explicit = [v.bankAccountId, v.date, v.amount, v.currency, v.direction].some(x => x !== undefined);
  if (fromCapture === explicit || (fromCapture && (!v.captureId || !v.position)) || (explicit && [v.bankAccountId, v.date, v.amount, v.currency, v.direction].some(x => x === undefined)))
    ctx.addIssue({ code: 'custom', message: 'Give either captureId and position, or bankAccountId, date, amount, currency and direction.' });
});

export function createCandidateLookup({ accounting, connection, captures }: { accounting: Accounting; connection: Connection; captures: CaptureStore }) {
  const near = (a: unknown, b: number) => typeof a === 'number' && Math.abs(a - b) <= 0.005;
  const dt = (iso: string) => `DateTime(${iso.slice(0, 4)},${iso.slice(5, 7)},${iso.slice(8, 10)})`;
  const shift = (iso: string, days: number) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const day = (r: Rec, key = 'Date') => paymentDate(r[`${key}String`]) ?? paymentDate(r[key]);
  async function pages(tenantId: string, path: string, key: string, query: Record<string, string | number | boolean>, signal: AbortSignal, keep: (r: Rec) => boolean) {
    const found: Rec[] = []; let scanned = 0, page = 1, complete = false;
    // Sequential paging keeps lookups well inside Xero's per-organisation concurrency limit.
    for (; page <= 5; page++) {
      const payload = await accounting.read(tenantId, path, { ...query, page }, signal) as Rec;
      const rows = Array.isArray(payload?.[key]) ? payload[key] as Rec[] : null;
      if (!rows) throw new XeroError('response_invalid', 'candidate_lookup', 'Xero returned an unexpected list. No records were changed.');
      scanned += rows.length; found.push(...rows.filter(keep));
      if (rows.length < 100) { complete = true; break; }
    }
    return { found, coverage: { recordsScanned: scanned, pagesRead: Math.min(page, 5), complete } };
  }
  return async function lookup(input: z.infer<typeof candidateInput>, signal: AbortSignal) {
    await connection.authorize(input.tenantId);
    if (connection.list().find(t => t.tenantId === input.tenantId)?.tenantType !== 'ORGANISATION') fail('candidate_lookup', 'Choose a connected organisation, not a practice.');
    let line: { bankAccountId: string; date: string; amount: number; currency: string; direction: 'spent' | 'received'; payee?: string | null; reference?: string | null; source: string };
    if (input.captureId) {
      const stored = captures.get(input.tenantId, input.captureId);
      const row = stored?.capture.lines[input.position! - 1];
      if (!stored || !row) fail('candidate_lookup', 'Capture row not found for the selected organisation. Read the capture again and use its row position.');
      line = { bankAccountId: stored.summary.accountId, date: captureDate(row.date), amount: amountOf(row.spent ?? row.received!), currency: stored.summary.currency,
        direction: row.spent !== null ? 'spent' : 'received', payee: row.payee, reference: row.reference, source: `capture ${stored.summary.id} row ${input.position}` };
    } else line = { bankAccountId: input.bankAccountId!, date: input.date!, amount: input.amount!, currency: input.currency!, direction: input.direction!, source: 'explicit input' };
    const accounts = z.object({ Accounts: z.array(z.record(z.string(), z.unknown())) }).safeParse(await accounting.read(input.tenantId, `/Accounts/${line.bankAccountId}`, {}, signal).catch(error => {
      if (error instanceof XeroError && error.category === 'provider_rejection') return {}; throw error;
    }));
    const account = accounts.success ? accounts.data.Accounts.find(a => String(a.AccountID).toLowerCase() === line.bankAccountId.toLowerCase()) : undefined;
    if (!account || account.Type !== 'BANK') fail('candidate_lookup', 'That bank account was not found in the selected organisation. Check the organisation and account.');
    if (typeof account.CurrencyCode === 'string' && account.CurrencyCode && account.CurrencyCode !== line.currency) fail('candidate_lookup', 'The line currency differs from the bank account currency. Check the statement line.');
    const from = shift(line.date, -input.windowDays), to = shift(line.date, input.windowDays), billFrom = shift(line.date, -input.billWindowDays);
    const spend = line.direction === 'spent';
    const bank = await pages(input.tenantId, '/BankTransactions', 'BankTransactions', { where: `BankAccount.AccountID==Guid("${line.bankAccountId}") AND Date>=${dt(from)} AND Date<=${dt(to)}` }, signal,
      r => near(r.Total, line.amount) && String(r.Type).startsWith(spend ? 'SPEND' : 'RECEIVE'));
    const type = spend ? 'ACCPAY' : 'ACCREC';
    const bills = await pages(input.tenantId, '/Invoices', 'Invoices', { where: `Type=="${type}" AND Date>=${dt(billFrom)} AND Date<=${dt(to)}${input.contactId ? ` AND Contact.ContactID==Guid("${input.contactId}")` : ''}`, summaryOnly: true }, signal,
      r => r.CurrencyCode === line.currency && (near(r.Total, line.amount) || near(r.AmountDue, line.amount) || near(r.AmountPaid, line.amount)));
    const payments = await pages(input.tenantId, '/Payments', 'Payments', { where: `Date>=${dt(from)} AND Date<=${dt(to)}` }, signal,
      r => String((r.Account as Rec | undefined)?.AccountID ?? '').toLowerCase() === line.bankAccountId.toLowerCase() && (near(r.Amount, line.amount) || near(r.BankAmount, line.amount)));
    const contact = (r: Rec) => (r.Contact as Rec | undefined)?.Name ?? null;
    return {
      statementLine: line,
      windows: { bankTransactionsAndPayments: { from, to }, [spend ? 'bills' : 'invoices']: { from: billFrom, to } },
      candidates: {
        bankTransactions: bank.found.map(r => ({ BankTransactionID: r.BankTransactionID, Type: r.Type, Status: r.Status, Date: day(r), Contact: contact(r), Reference: r.Reference ?? null, Total: r.Total, CurrencyCode: r.CurrencyCode, IsReconciled: r.IsReconciled ?? null })),
        [spend ? 'bills' : 'invoices']: bills.found.map(r => ({ InvoiceID: r.InvoiceID, Status: r.Status, InvoiceNumber: r.InvoiceNumber ?? null, Reference: r.Reference ?? null, Contact: contact(r), Date: day(r), DueDate: day(r, 'DueDate'),
          Total: r.Total, AmountDue: r.AmountDue, AmountPaid: r.AmountPaid, CurrencyCode: r.CurrencyCode, HasAttachments: r.HasAttachments ?? null })),
        payments: payments.found.map(r => { const inv = (r.Invoice as Rec | undefined) ?? {}; return { PaymentID: r.PaymentID, Date: day(r), Amount: r.Amount, BankAmount: r.BankAmount ?? null, Status: r.Status, PaymentType: r.PaymentType ?? null,
          IsReconciled: r.IsReconciled ?? null, Reference: r.Reference ?? null, Invoice: { InvoiceID: inv.InvoiceID ?? null, InvoiceNumber: inv.InvoiceNumber ?? null, Type: inv.Type ?? null, Contact: contact(inv) } }; }),
      },
      coverage: { bankTransactions: bank.coverage, [spend ? 'bills' : 'invoices']: bills.coverage, payments: payments.coverage },
      notice: 'Candidates for a duplicate check only. This is not a complete inventory: it covers this organisation, the stated windows and exact-amount matches in the line currency, up to five pages per record type. Cross-currency bills, split or partial settlements, overpayments, prepayments, credit notes, manual journals, expense claims and unreconciled bank-feed statement lines are not searched. Amount alone is not a match; confirm payee, date, reference and evidence. No records were changed.',
    };
  };
}
