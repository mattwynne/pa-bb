// Synthetic Xero organisation "Example Co" (CAD). No real account data.
import { createAccounting, computeTotals, type InvoiceFields } from '../accounting.ts';
import { world } from './support.ts';
export const CONTACT = '66666666-6666-4666-8666-666666666666', CAFE = '67676767-6767-4767-8767-676767676767';
export const BANK = '44444444-4444-4444-8444-444444444444', CATEGORY = '77777777-7777-4777-8777-777777777777', OPTION = '88888888-8888-4888-8888-888888888888';
export const NEW_BILL = '99999999-9999-4999-8999-999999999999';
type Rec = Record<string, unknown>;
const legacy = (iso: string) => `/Date(${Date.parse(iso + 'T00:00:00Z')}+0000)/`;

export function fakeXero() {
  const w = world(); w.seed();
  const state = {
    contacts: [{ ContactID: CONTACT, Name: 'Acme Workshop', ContactStatus: 'ACTIVE' }, { ContactID: CAFE, Name: 'Corner Cafe', ContactStatus: 'ACTIVE' }] as Rec[],
    accounts: [{ AccountID: BANK, Code: '090', Name: 'Example CAD Operating', Type: 'BANK', Status: 'ACTIVE', CurrencyCode: 'CAD' },
      { AccountID: '12121212-1212-4212-8212-121212121212', Code: '5160', Name: 'Consulting expenses', Type: 'EXPENSE', Status: 'ACTIVE' },
      { AccountID: '13131313-1313-4313-8313-131313131313', Code: '5055', Name: 'Meals', Type: 'EXPENSE', Status: 'ACTIVE' },
      { AccountID: '14141414-1414-4414-8414-141414141414', Code: '9999', Name: 'Old', Type: 'EXPENSE', Status: 'ARCHIVED' }] as Rec[],
    taxRates: [{ TaxType: 'INPUT', Name: 'GST on purchases', Status: 'ACTIVE', EffectiveRate: 5, CanApplyToExpenses: true, CanApplyToRevenue: false },
      { TaxType: 'NONE', Name: 'No tax', Status: 'ACTIVE', EffectiveRate: 0, CanApplyToExpenses: true, CanApplyToRevenue: true }] as Rec[],
    tracking: [{ TrackingCategoryID: CATEGORY, Name: 'Consulting', Status: 'ACTIVE', Options: [{ TrackingOptionID: OPTION, Name: 'Widgets', Status: 'ACTIVE' }] }] as Rec[],
    invoices: [] as Rec[], bankTransactions: [] as Rec[], payments: [] as Rec[], attachments: new Map<string, { FileName: string; ContentLength: number }[]>(),
    tamper: undefined as undefined | ((invoice: Rec) => void), failUpload: false,
  };
  w.setHandler((url, init) => {
    const path = url.pathname.replace('/api.xro/2.0', ''), method = init.method ?? 'GET';
    if (method === 'POST' && path === '/Invoices') {
      const sent = JSON.parse(init.body as string).Invoices[0] as InvoiceFields & Rec;
      const rates = new Map(state.taxRates.map(r => [String(r.TaxType), Number(r.EffectiveRate)]));
      const totals = computeTotals(sent, rates);
      const created: Rec = { ...sent, InvoiceID: NEW_BILL, Contact: state.contacts.find(c => c.ContactID === sent.Contact?.ContactID), Date: legacy(sent.Date!), DateString: `${sent.Date}T00:00:00`,
        ...totals, AmountDue: totals.Total, AmountPaid: 0, CurrencyRate: 1, LineAmountTypes: sent.LineAmountTypes ?? 'Exclusive',
        LineItems: sent.LineItems!.map(l => ({ ...l, Quantity: l.Quantity ?? 1, Tracking: (l.Tracking ?? []).map(t => {
          const c = state.tracking.find(x => 'TrackingCategoryID' in t && x.TrackingCategoryID === t.TrackingCategoryID)!;
          return { TrackingCategoryID: c.TrackingCategoryID, Name: c.Name, Option: (c.Options as Rec[]).find(o => 'TrackingOptionID' in t && o.TrackingOptionID === t.TrackingOptionID)!.Name };
        }) })) };
      state.tamper?.(created); state.invoices.push(created);
      return Response.json({ Invoices: [created] });
    }
    if (method === 'POST' && /^\/Invoices\/[^/]+\/Attachments\//.test(path)) {
      if (state.failUpload) throw new Error('SECRET_UPLOAD_FAILURE PRIVATE_CONTENT');
      const invoiceId = path.split('/')[2]!, list = state.attachments.get(invoiceId) ?? [];
      list.push({ FileName: decodeURIComponent(path.split('/').at(-1)!), ContentLength: (init.body as Uint8Array).byteLength }); state.attachments.set(invoiceId, list);
      return Response.json({ Attachments: list });
    }
    if (method !== 'GET') return new Response(null, { status: 405 });
    let m: RegExpExecArray | null;
    if ((m = /^\/Contacts\/(.+)$/.exec(path))) { const c = state.contacts.find(x => x.ContactID === m![1]); return c ? Response.json({ Contacts: [c] }) : new Response(null, { status: 404 }); }
    if ((m = /^\/Accounts\/(.+)$/.exec(path))) { const a = state.accounts.find(x => x.AccountID === m![1]); return a ? Response.json({ Accounts: [a] }) : new Response(null, { status: 404 }); }
    if (path === '/Accounts') return Response.json({ Accounts: state.accounts });
    if (path === '/TaxRates') return Response.json({ TaxRates: state.taxRates });
    if (path === '/TrackingCategories') return Response.json({ TrackingCategories: state.tracking });
    if ((m = /^\/Invoices\/([^/]+)\/Attachments$/.exec(path))) return Response.json({ Attachments: state.attachments.get(m[1]!) ?? [] });
    if ((m = /^\/Invoices\/([^/]+)$/.exec(path))) { const i = state.invoices.find(x => x.InvoiceID === m![1]); return i ? Response.json({ Invoices: [i] }) : new Response(null, { status: 404 }); }
    const page = Number(url.searchParams.get('page') ?? 1), slice = (rows: Rec[]) => rows.slice((page - 1) * 100, page * 100);
    if (path === '/Invoices') { const type = /Type=="(\w+)"/.exec(url.searchParams.get('where') ?? '')?.[1]; return Response.json({ Invoices: slice(state.invoices.filter(i => !type || i.Type === type)) }); }
    if (path === '/BankTransactions') return Response.json({ BankTransactions: slice(state.bankTransactions) });
    if (path === '/Payments') return Response.json({ Payments: slice(state.payments) });
    return new Response(null, { status: 404 });
  });
  const accounting = createAccounting({ connection: w.connection, fetcher: w.fetcher, signal: w.controller.signal });
  return { ...w, state, accounting, writes: () => w.calls.filter(c => c.init.method !== 'GET') };
}
/** The synthetic Acme Workshop bill from the worked example: CAD 100.00 + 5% GST, coded 5160 with Consulting: Widgets tracking. */
export const acmeBill = (overrides: Partial<InvoiceFields> = {}): InvoiceFields => ({ Type: 'ACCPAY', Contact: { ContactID: CONTACT }, Date: '2026-12-01', DueDate: '2026-12-01', CurrencyCode: 'CAD',
  Reference: 'ACME-1001', LineAmountTypes: 'Exclusive', Status: 'AUTHORISED',
  LineItems: [{ Description: 'Workshop consulting', Quantity: 1, UnitAmount: 100, AccountCode: '5160', TaxType: 'INPUT', Tracking: [{ Name: 'Consulting', Option: 'Widgets' }] }], ...overrides });
export const acmeTotals = { SubTotal: 100, TotalTax: 5, Total: 105 };
