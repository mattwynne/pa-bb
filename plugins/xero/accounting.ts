import { z } from 'zod';
import { XeroError } from './diagnostic.ts';
import { providerFetch, responseJson, type Connection } from './connection.ts';

export const id = z.uuid();
export const querySchema = z.record(z.string().min(1).max(100), z.union([z.string().max(2000), z.number().finite(), z.boolean()]));
export const lineItem = z.object({ Description: z.string().max(4000).optional(), Quantity: z.number().finite().optional(), UnitAmount: z.number().finite().optional(),
  AccountCode: z.string().max(50).optional(), TaxType: z.string().max(100).optional(), TaxAmount: z.number().finite().optional(),
  LineItemID: id.optional(), ItemCode: z.string().max(50).optional(), DiscountRate: z.number().finite().optional(),
  Tracking: z.array(z.union([z.object({ TrackingCategoryID: id, TrackingOptionID: id }).strict(), z.object({ Name: z.string().trim().min(1).max(100), Option: z.string().trim().min(1).max(100) }).strict()])).max(2).optional(),
}).strict();
const date = z.iso.date();
export const invoiceFields = z.object({
  Type: z.enum(['ACCREC', 'ACCPAY']).optional(), Contact: z.object({ ContactID: id }).strict().optional(),
  LineItems: z.array(lineItem).min(1).max(100).optional(),
  Date: date.optional(), DueDate: date.optional(), Reference: z.string().max(2000).optional(), InvoiceNumber: z.string().min(1).max(255).optional(),
  Status: z.enum(['DRAFT', 'SUBMITTED', 'AUTHORISED', 'DELETED', 'VOIDED']).optional(),
  CurrencyCode: z.string().regex(/^[A-Z]{3}$/).optional(), CurrencyRate: z.number().positive().finite().optional(),
  LineAmountTypes: z.enum(['Exclusive', 'Inclusive', 'NoTax']).optional(),
}).strict();
export type InvoiceFields = z.infer<typeof invoiceFields>;
const money = z.number().finite().min(-1e12).max(1e12);
export const expectedTotals = z.object({ SubTotal: money.optional(), TotalTax: money, Total: money }).strict()
  .describe('Totals shown on the verified source evidence. Required for AUTHORISED creation; compared before the write and on read-back.');
export const createOptions = z.object({ expectedTotals: expectedTotals.optional(),
  reviewedDuplicateIds: z.array(id).max(20).default([]).describe('Exact existing invoice IDs the user reviewed and confirmed are not this record. Only these candidates are allowed to remain.'),
}).strict();
export type CreateOptions = z.input<typeof createOptions>;
type Rec = Record<string, unknown>;
const near = (a: unknown, b: number, tolerance = 0.005) => typeof a === 'number' && Math.abs(a - b) <= tolerance;
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const ymd = (iso: string) => `DateTime(${iso.slice(0, 4)},${iso.slice(5, 7)},${iso.slice(8, 10)})`;
export function shiftDate(iso: string, days: number) { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
/** Computes Xero-style line totals (tax rounded per line) from verified tax rates. */
export function computeTotals(fields: InvoiceFields, rates: Map<string, number>) {
  const mode = fields.LineAmountTypes ?? 'Exclusive'; let sub = 0, tax = 0;
  for (const line of fields.LineItems ?? []) {
    const amount = round2((line.Quantity ?? 1) * (line.UnitAmount ?? 0) * (1 - (line.DiscountRate ?? 0) / 100));
    const rate = rates.get(line.TaxType ?? '') ?? 0;
    const lineTax = mode === 'NoTax' ? 0 : line.TaxAmount ?? round2(mode === 'Inclusive' ? amount - amount / (1 + rate / 100) : amount * rate / 100);
    sub += mode === 'Inclusive' ? amount - lineTax : amount; tax += lineTax;
  }
  return { SubTotal: round2(sub), TotalTax: round2(tax), Total: round2(sub + tax) };
}
const record = z.record(z.string(), z.unknown());
const invoiceResponse = z.object({ Invoices: z.array(record).min(1) });
function fail(message: string): never { throw new XeroError('input', 'accounting_validation', message); }
function singleton(payload: unknown) {
  const parsed = invoiceResponse.safeParse(payload);
  if (!parsed.success || parsed.data.Invoices.length !== 1) throw new XeroError('response_invalid', 'invoice_read', 'Xero did not return exactly one invoice. No further change was attempted.');
  return parsed.data.Invoices[0]!;
}
export function paymentDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(value); if (iso) return iso[1]!;
  const legacy = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  if (!legacy) return null;
  const date = new Date(Number(legacy[1])); return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}
const readPaths = /^\/(?:Invoices(?:\/[a-f\d-]{36}(?:\/(?:History|Attachments))?)?|Contacts(?:\/[a-f\d-]{36})?|Accounts(?:\/[a-f\d-]{36})?|Payments(?:\/[a-f\d-]{36})?|BankTransactions(?:\/[a-f\d-]{36})?|Reports\/(?:BankSummary|TrialBalance|ProfitAndLoss|BalanceSheet)|Organisation|TaxRates|Currencies|TrackingCategories|Items)$/i;

export function createAccounting({ connection, fetcher = fetch, signal }: { connection: Connection; fetcher?: typeof fetch; signal: AbortSignal }) {
  async function request(tenantId: string, path: string, method = 'GET', body?: unknown, query: z.infer<typeof querySchema> = {}, callerSignal?: AbortSignal, key?: string, contentType = 'application/json') {
    id.parse(tenantId);
    const auth = await connection.authorize(tenantId);
    const url = new URL(`https://api.xero.com/api.xro/2.0${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
    const mutation = method !== 'GET';
    auth.ensure();
    const combined = AbortSignal.any([signal, callerSignal ?? signal]);
    const payload = await connection.slot(tenantId, async () => {
      const response = await providerFetch(fetcher, url, { method, signal: combined,
        headers: { Authorization: `Bearer ${auth.token}`, 'xero-tenant-id': tenantId, Accept: 'application/json', 'Content-Type': contentType, ...(key ? { 'Idempotency-Key': key } : {}) },
        body: mutation ? contentType === 'application/json' ? JSON.stringify(body) : body as BodyInit : undefined,
      }, mutation ? 'accounting_write' : 'accounting_read', mutation);
      return responseJson(response, mutation ? 'accounting_write' : 'accounting_read');
    }, combined); auth.ensure();
    // Xero can report validation failures inside HTTP 200 responses. Never claim these writes succeeded.
    const rejected = (value: unknown): boolean => Boolean(value && typeof value === 'object' && (
      ('HasErrors' in value && value.HasErrors === true) || ('ValidationErrors' in value && Array.isArray(value.ValidationErrors) && value.ValidationErrors.length) ||
      Object.values(value).some(v => Array.isArray(v) && v.some(rejected))));
    if (rejected(payload)) throw new XeroError('provider_result', 'accounting_result', 'Xero reported validation errors. No successful change is confirmed. Read the record and check its fields before retrying.');
    return payload;
  }
  async function readInvoice(tenantId: string, invoiceId: string, callerSignal?: AbortSignal) {
    id.parse(invoiceId); const value = singleton(await request(tenantId, `/Invoices/${invoiceId}`, 'GET', undefined, {}, callerSignal));
    if (value.InvoiceID !== invoiceId) throw new XeroError('response_invalid', 'invoice_read', 'Xero returned a different invoice. No further change was attempted.');
    return value;
  }
  async function list<T>(tenantId: string, path: string, key: string, query: Record<string, string | number | boolean>, callerSignal?: AbortSignal) {
    const payload = await request(tenantId, path, 'GET', undefined, query, callerSignal) as Rec;
    const value = payload?.[key];
    if (!Array.isArray(value)) throw new XeroError('response_invalid', 'accounting_read', 'Xero returned an unexpected list. No change was attempted.');
    return value as T[];
  }
  /** Read-only checks before creation: contact, account codes, tax types, tracking and narrow duplicate candidates. */
  async function precheck(tenantId: string, fields: InvoiceFields, opts: z.infer<typeof createOptions>, callerSignal?: AbortSignal) {
    const contactId = fields.Contact!.ContactID;
    let contact: Rec | undefined;
    try { contact = (await list<Rec>(tenantId, `/Contacts/${contactId}`, 'Contacts', {}, callerSignal)).find(c => c.ContactID === contactId); }
    catch (error) { if (!(error instanceof XeroError) || error.category !== 'provider_rejection') throw error; }
    if (!contact || (contact.ContactStatus !== undefined && contact.ContactStatus !== 'ACTIVE')) fail('The contact was not found as an active contact in this organisation. Choose an existing contact; creating or editing contacts is separate authorized work. No record was created.');
    const lines = fields.LineItems!;
    const codes = [...new Set(lines.flatMap(line => line.AccountCode ? [line.AccountCode] : []))];
    if (codes.length) {
      const accounts = await list<Rec>(tenantId, '/Accounts', 'Accounts', {}, callerSignal);
      for (const code of codes) {
        const account = accounts.find(a => a.Code === code);
        if (!account || account.Status !== 'ACTIVE' || account.Type === 'BANK') fail(`Account code ${code} is not an active non-bank account in this organisation. No record was created.`);
      }
    }
    const rates = new Map<string, number>(), types = [...new Set(lines.flatMap(line => line.TaxType ? [line.TaxType] : []))];
    if (types.length) {
      const taxRates = await list<Rec>(tenantId, '/TaxRates', 'TaxRates', {}, callerSignal);
      for (const type of types) {
        const rate = taxRates.find(r => r.TaxType === type);
        const usable = fields.Type === 'ACCPAY' ? rate?.CanApplyToExpenses : rate?.CanApplyToRevenue;
        const effective = typeof rate?.EffectiveRate === 'number' ? rate.EffectiveRate : typeof rate?.EffectiveRate === 'string' ? Number(rate.EffectiveRate) : NaN;
        if (!rate || rate.Status !== 'ACTIVE' || usable === false || !Number.isFinite(effective)) fail(`Tax type ${type} is not an active ${fields.Type === 'ACCPAY' ? 'expense' : 'revenue'} tax rate in this organisation. No record was created.`);
        rates.set(type, effective);
      }
    }
    // Resolve tracking names to IDs and confirm every option is active.
    const tracking = new Map<string, { category: string; option: string }>();
    let payload: InvoiceFields = fields;
    if (lines.some(line => line.Tracking?.length)) {
      const categories = await list<Rec>(tenantId, '/TrackingCategories', 'TrackingCategories', {}, callerSignal);
      payload = { ...fields, LineItems: lines.map(line => ({ ...line, ...(line.Tracking ? { Tracking: line.Tracking.map(t => {
        const category = categories.find(c => c.Status === 'ACTIVE' && ('TrackingCategoryID' in t ? c.TrackingCategoryID === t.TrackingCategoryID : c.Name === t.Name));
        const options = Array.isArray(category?.Options) ? category.Options as Rec[] : [];
        const option = options.find(o => o.Status === 'ACTIVE' && ('TrackingOptionID' in t ? o.TrackingOptionID === t.TrackingOptionID : o.Name === t.Option));
        if (!category || !option || typeof category.TrackingCategoryID !== 'string' || typeof option.TrackingOptionID !== 'string') fail('A tracking category or option is not active in this organisation. Use the exact names or IDs from its tracking categories. No record was created.');
        tracking.set(option.TrackingOptionID, { category: String(category.Name), option: String(option.Name) });
        return { TrackingCategoryID: category.TrackingCategoryID, TrackingOptionID: option.TrackingOptionID };
      }) } : {}) })) };
    }
    const computed = computeTotals(payload, rates);
    if (opts.expectedTotals) {
      const e = opts.expectedTotals, cents = 0.01 * lines.length + 0.001;
      if (Math.abs(computed.Total - e.Total) > cents || Math.abs(computed.TotalTax - e.TotalTax) > cents || (e.SubTotal !== undefined && Math.abs(computed.SubTotal - e.SubTotal) > cents))
        fail(`The lines compute to subtotal ${computed.SubTotal}, tax ${computed.TotalTax}, total ${computed.Total}, which differs from the evidence totals. Check quantities, amounts, LineAmountTypes and tax types. No record was created.`);
    }
    const duplicates = await duplicateCandidates(tenantId, payload, opts.expectedTotals?.Total ?? computed.Total, callerSignal);
    const unreviewed = duplicates.candidates.filter(c => !opts.reviewedDuplicateIds.includes(String(c.InvoiceID)));
    if (unreviewed.length) throw new XeroError('input', 'invoice_duplicate_check', `Possible duplicate${unreviewed.length > 1 ? 's' : ''} found: ${unreviewed.map(c => `${c.InvoiceID} (${c.Status}, ${c.Total} ${c.CurrencyCode}, ${c.Date})`).join('; ')}. Inspect ${unreviewed.length > 1 ? 'them' : 'it'}; reuse a matching record, or pass reviewedDuplicateIds only after confirming each is a different purchase. No record was created.`);
    return { payload, computed, duplicates, tracking };
  }
  async function duplicateCandidates(tenantId: string, fields: InvoiceFields, total: number, callerSignal?: AbortSignal) {
    const from = shiftDate(fields.Date!, -45), to = shiftDate(fields.Date!, 45);
    const where = `Type==${JSON.stringify(fields.Type)} AND Contact.ContactID==Guid("${fields.Contact!.ContactID}") AND Date>=${ymd(from)} AND Date<=${ymd(to)}`;
    const seen: Rec[] = []; let complete = false;
    for (let page = 1; page <= 3; page++) {
      const rows = await list<Rec>(tenantId, '/Invoices', 'Invoices', { where, page, summaryOnly: true }, callerSignal);
      seen.push(...rows); if (rows.length < 100) { complete = true; break; }
    }
    if (!complete) fail('More than 300 records exist for this contact around that date, so duplicates could not be ruled out. Narrow the review manually. No record was created.');
    const text = (v: unknown) => typeof v === 'string' ? v.trim().toLowerCase() : '';
    const candidates = seen.filter(r => !['DELETED', 'VOIDED'].includes(String(r.Status)) && (
      (near(r.Total, total) && r.CurrencyCode === fields.CurrencyCode) ||
      (fields.InvoiceNumber && text(r.InvoiceNumber) === text(fields.InvoiceNumber)) ||
      (fields.Reference && text(r.Reference) === text(fields.Reference))))
      .map(r => ({ InvoiceID: r.InvoiceID, Status: r.Status, InvoiceNumber: r.InvoiceNumber, Reference: r.Reference, Date: paymentDate(r.DateString) ?? paymentDate(r.Date), Total: r.Total, CurrencyCode: r.CurrencyCode }));
    return { window: { from, to }, searched: seen.length, coverage: 'same contact and type within 45 days; deleted and voided records excluded', candidates };
  }
  function compareCreated(sent: InvoiceFields, status: string, after: Rec, totals: z.infer<typeof expectedTotals> | undefined, tracking: Map<string, { category: string; option: string }>) {
    const out: string[] = [], same = (a: unknown, b: unknown) => (a ?? '') === (b ?? '');
    if (after.Status !== status) out.push('status');
    if ((after.Contact as Rec | undefined)?.ContactID !== sent.Contact!.ContactID) out.push('contact');
    if (after.Type !== sent.Type) out.push('type');
    if (sent.Reference !== undefined && !same(after.Reference, sent.Reference)) out.push('reference');
    if (sent.InvoiceNumber !== undefined && !same(after.InvoiceNumber, sent.InvoiceNumber)) out.push('invoice number');
    if ((paymentDate(after.DateString) ?? paymentDate(after.Date)) !== sent.Date) out.push('date');
    if (sent.DueDate !== undefined && (paymentDate(after.DueDateString) ?? paymentDate(after.DueDate)) !== sent.DueDate) out.push('due date');
    if (after.CurrencyCode !== sent.CurrencyCode) out.push('currency');
    if (sent.CurrencyRate !== undefined && !near(after.CurrencyRate, sent.CurrencyRate, 1e-6)) out.push('currency rate');
    if (sent.LineAmountTypes !== undefined && after.LineAmountTypes !== sent.LineAmountTypes) out.push('line amount types');
    if (totals && (!near(after.Total, totals.Total) || !near(after.TotalTax, totals.TotalTax) || (totals.SubTotal !== undefined && !near(after.SubTotal, totals.SubTotal)))) out.push('totals');
    const lines = Array.isArray(after.LineItems) ? after.LineItems as Rec[] : [];
    if (lines.length !== sent.LineItems!.length) out.push('line count');
    else sent.LineItems!.forEach((line, i) => {
      const got = lines[i]!, n = i + 1;
      if (line.AccountCode !== undefined && got.AccountCode !== line.AccountCode) out.push(`line ${n} account`);
      if (line.TaxType !== undefined && got.TaxType !== line.TaxType) out.push(`line ${n} tax type`);
      if (line.TaxAmount !== undefined && !near(got.TaxAmount, line.TaxAmount)) out.push(`line ${n} tax amount`);
      if (line.UnitAmount !== undefined && !near(got.UnitAmount, line.UnitAmount)) out.push(`line ${n} unit amount`);
      if (line.Quantity !== undefined && !near(got.Quantity, line.Quantity, 1e-6)) out.push(`line ${n} quantity`);
      if (line.Description !== undefined && !same(got.Description, line.Description)) out.push(`line ${n} description`);
      const want = (line.Tracking ?? []).map(t => 'TrackingOptionID' in t ? t.TrackingOptionID : '').sort();
      const have = (Array.isArray(got.Tracking) ? got.Tracking as Rec[] : []).map(t => typeof t.TrackingOptionID === 'string' ? t.TrackingOptionID
        : [...tracking].find(([, v]) => v.category === t.Name && v.option === t.Option)?.[0] ?? `?${String(t.Option)}`).sort();
      if (JSON.stringify(want) !== JSON.stringify(have)) out.push(`line ${n} tracking`);
    });
    return out;
  }
  async function verify(tenantId: string, invoiceId: string, callerSignal?: AbortSignal) {
    try { return await readInvoice(tenantId, invoiceId, callerSignal); }
    catch { throw new XeroError('verification', 'invoice_verification', 'Xero accepted the write, but the follow-up read failed. The change may already be saved. Inspect the invoice before retrying.', true); }
  }
  return {
    async read(tenantId: string, path: string, query: z.infer<typeof querySchema> = {}, callerSignal?: AbortSignal) {
      if (!readPaths.test(path) || path.includes('..')) fail('Use a supported Accounting API path, not a URL, query string or bank-feed endpoint.');
      querySchema.parse(query); return request(tenantId, path, 'GET', undefined, query, callerSignal);
    },
    readInvoice,
    async createInvoice(tenantId: string, fields: InvoiceFields, key: string, callerSignal?: AbortSignal, options: CreateOptions = {}) {
      const parsed = invoiceFields.parse(fields), opts = createOptions.parse(options);
      if (!parsed.Type || !parsed.Contact || !parsed.LineItems || !parsed.CurrencyCode || !parsed.Date) fail('Specify Type, existing ContactID, LineItems, CurrencyCode and Date. Verify the source and search for duplicates first.');
      const status = parsed.Status ?? 'DRAFT';
      if (status !== 'DRAFT' && status !== 'AUTHORISED') fail('Create invoices and bills as DRAFT, or as AUTHORISED when the user’s request authorizes approval. No record was created.');
      if (status === 'AUTHORISED') {
        if (!opts.expectedTotals) fail('AUTHORISED creation needs expectedTotals (TotalTax and Total from the verified evidence). No record was created.');
        if (parsed.LineItems.some(line => !line.AccountCode || !line.TaxType || line.UnitAmount === undefined)) fail('AUTHORISED creation needs AccountCode, TaxType and UnitAmount on every line. No record was created.');
      }
      const before = await precheck(tenantId, parsed, opts, callerSignal);
      const created = singleton(await request(tenantId, '/Invoices', 'POST', { Invoices: [{ ...before.payload, Status: status }] }, {}, callerSignal, key));
      const invoiceId = id.safeParse(created.InvoiceID);
      if (!invoiceId.success) throw new XeroError('verification', 'invoice_verification', `Xero may have created the ${status === 'DRAFT' ? 'draft' : 'approved record'}, but returned no usable ID. Search for it before trying again.`, true);
      const after = await verify(tenantId, invoiceId.data, callerSignal);
      const mismatched = compareCreated(before.payload, status, after, opts.expectedTotals ?? (status === 'DRAFT' ? undefined : before.computed), before.tracking);
      if (mismatched.length) throw new XeroError('verification', 'invoice_verification', `Xero created ${invoiceId.data} as ${String(after.Status)}, but its read-back differs in: ${mismatched.join(', ')}. Inspect it and agree a correction; do not create a replacement or retry.`);
      return { invoice: after, verification: { status: after.Status, checked: ['status', 'contact', 'reference', 'invoice number', 'dates', 'currency', 'totals', 'line coding', 'tax', 'tracking'],
        computedTotals: before.computed, duplicateCheck: before.duplicates }, notice: 'Creating or approving a record does not record a payment or reconcile a bank line.' };
    },
    async updateInvoice(tenantId: string, invoiceId: string, fields: InvoiceFields, key: string, callerSignal?: AbortSignal) {
      const patch = invoiceFields.parse(fields);
      if (!Object.keys(patch).length) fail('Provide at least one invoice field to change.');
      const before = await readInvoice(tenantId, invoiceId, callerSignal);
      if (patch.Type && patch.Type !== before.Type) fail('Changing between a supplier bill and a sales invoice is not supported.');
      const currencyChanged = patch.CurrencyCode !== undefined && patch.CurrencyCode !== before.CurrencyCode;
      if (currencyChanged && (before.Status !== 'DRAFT' || (patch.Status && patch.Status !== 'DRAFT'))) fail('Change currency only while the invoice remains DRAFT. Review the new exchange rate before approving separately.');
      if (!currencyChanged && patch.CurrencyRate === undefined) {
        if (typeof before.CurrencyRate !== 'number' || !Number.isFinite(before.CurrencyRate) || before.CurrencyRate <= 0) fail('The current exchange rate could not be verified. No change was attempted.');
        patch.CurrencyRate = before.CurrencyRate;
      }
      if (currencyChanged && patch.CurrencyRate !== undefined) fail('Do not carry an old rate across a currency change. Omit CurrencyRate, keep DRAFT and inspect the newly calculated rate.');
      await request(tenantId, `/Invoices/${invoiceId}`, 'POST', { Invoices: [{ ...patch, InvoiceID: invoiceId }] }, {}, callerSignal, key);
      const after = await verify(tenantId, invoiceId, callerSignal);
      const invariantFields = ['CurrencyCode', 'CurrencyRate', 'Date', 'DueDate', 'Total', 'AmountDue', 'AmountPaid', 'Status'];
      const referenceOnly = Object.keys(fields).every(k => k === 'Reference');
      const invariantsChanged = referenceOnly && invariantFields.some(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      const mismatched = (patch.Reference !== undefined && !['DELETED', 'VOIDED'].includes(patch.Status ?? '') && after.Reference !== patch.Reference) ||
        (patch.CurrencyCode !== undefined && after.CurrencyCode !== patch.CurrencyCode) ||
        (patch.CurrencyRate !== undefined && after.CurrencyRate !== patch.CurrencyRate) ||
        (patch.Status !== undefined && after.Status !== patch.Status);
      if (invariantsChanged || mismatched) throw new XeroError('verification', 'invoice_verification', 'The write was applied but verification found unexpected or unchanged fields. Inspect the invoice, exchange rate, dates, totals and payment state; do not retry automatically.', true);
      return { invoice: after, ...(patch.Reference !== undefined && ['DELETED', 'VOIDED'].includes(patch.Status ?? '') ? { warning: 'Xero may ignore Reference during deletion or voiding. Add and verify a separate history note for the correction explanation.' } : {}) };
    },
    async addHistory(tenantId: string, invoiceId: string, details: string, key: string, callerSignal?: AbortSignal) {
      id.parse(invoiceId); await readInvoice(tenantId, invoiceId, callerSignal);
      const response = await request(tenantId, `/Invoices/${invoiceId}/History`, 'PUT', { HistoryRecords: [{ Details: details }] }, {}, callerSignal, key);
      try {
        const history = await request(tenantId, `/Invoices/${invoiceId}/History`, 'GET', undefined, {}, callerSignal);
        const parsed = z.object({ HistoryRecords: z.array(z.object({ Details: z.string() })) }).safeParse(history);
        if (!parsed.success || !parsed.data.HistoryRecords.some(note => note.Details === details)) throw new Error();
        return { response, history };
      } catch { throw new XeroError('verification', 'history_verification', 'The history write may be saved, but its note could not be verified. Inspect invoice history before retrying.', true); }
    },
    async createPayment(tenantId: string, input: { invoiceId: string; accountId: string; amount: number; currency: string; date: string; reference?: string }, key: string, callerSignal?: AbortSignal) {
      const before = await readInvoice(tenantId, input.invoiceId, callerSignal);
      if (before.Status !== 'AUTHORISED' || typeof before.AmountDue !== 'number' || input.amount <= 0 || input.amount > before.AmountDue) fail('Payment requires an AUTHORISED invoice and a positive amount no greater than its verified amount due. Check existing payments first.');
      id.parse(input.accountId);
      const accounts = await request(tenantId, `/Accounts/${input.accountId}`, 'GET', undefined, {}, callerSignal) as { Accounts?: Record<string, unknown>[] };
      const account = accounts.Accounts?.find(a => a.AccountID === input.accountId);
      if (!account || account.Status !== 'ACTIVE' || (account.Type !== 'BANK' && account.EnablePaymentsToAccount !== true)) fail('Choose an active bank account or an account enabled for payments.');
      if (input.currency !== before.CurrencyCode || account.CurrencyCode !== input.currency) fail('This helper records same-currency payments only. For an authorized cross-currency recording, use a discovered Payment operation through xero_request with verified bill-currency Amount and bank-currency BankAmount, or use the manual handoff. Do not send money again.');
      const payments = Array.isArray(before.Payments) ? before.Payments as Record<string, unknown>[] : [];
      if (payments.some(p => p.Amount === input.amount && (paymentDate(p.DateString) === input.date || paymentDate(p.Date) === input.date))) fail('A payment with the same date and amount already exists. Inspect it and match the existing payment instead of recording another.');
      const response = await request(tenantId, '/Payments', 'POST', { Payments: [{ Invoice: { InvoiceID: input.invoiceId }, Account: { AccountID: input.accountId }, Amount: input.amount, Date: input.date, Reference: input.reference }] }, {}, callerSignal, key);
      const receipt = z.object({ Payments: z.array(z.object({ PaymentID: id, Amount: z.number() })).length(1) }).safeParse(response);
      if (!receipt.success || receipt.data.Payments[0]!.Amount !== input.amount) throw new XeroError('verification', 'payment_verification', 'Xero did not confirm the requested payment. It may already be saved. Inspect the invoice and payments before retrying.', true);
      const after = await verify(tenantId, input.invoiceId, callerSignal);
      if (typeof after.AmountDue !== 'number' || Math.abs(after.AmountDue - (before.AmountDue - input.amount)) > 0.005)
        throw new XeroError('verification', 'payment_verification', 'The payment request was accepted, but the remaining balance did not verify. Inspect invoice payments before retrying.', true);
      return { response, invoice: after, notice: 'Records a payment made outside Xero; does not send money or reconcile a statement line.' };
    },
    async attach(tenantId: string, invoiceId: string, fileName: string, bytes: Uint8Array, contentType: string, key: string, callerSignal?: AbortSignal) {
      id.parse(invoiceId); await readInvoice(tenantId, invoiceId, callerSignal);
      const response = await request(tenantId, `/Invoices/${invoiceId}/Attachments/${encodeURIComponent(fileName)}`, 'POST', bytes, { IncludeOnline: false }, callerSignal, key, contentType);
      try {
        const listing = await request(tenantId, `/Invoices/${invoiceId}/Attachments`, 'GET', undefined, {}, callerSignal);
        const parsed = z.object({ Attachments: z.array(z.object({ FileName: z.string(), ContentLength: z.number() })) }).safeParse(listing);
        if (!parsed.success || !parsed.data.Attachments.some(file => file.FileName === fileName && file.ContentLength === bytes.byteLength)) throw new Error();
        return { response, verified: 'Attachment name and byte length verified on the invoice.' };
      } catch { throw new XeroError('verification', 'attachment_verification', 'The attachment may have been saved, but its name and length could not be verified. Inspect attachments before retrying or archiving source email.', true); }
    },
  };
}
