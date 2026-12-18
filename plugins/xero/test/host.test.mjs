import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';
import { link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Synthetic public SDK fixtures only. No real account, credentials or Xero calls.
const TENANT = '11111111-1111-4111-8111-111111111111', INVOICE = '33333333-3333-4333-8333-333333333333';
const policyCatalog = { vaults: [{ id: 'mirror-a', root: 'Notebooks/Business', name: 'Business' }, { id: 'mirror-b', root: '', name: 'Personal' }], incomplete: false };
const scopes = 'offline_access accounting.invoices accounting.contacts.read accounting.settings.read accounting.payments accounting.attachments accounting.banktransactions.read accounting.reports.banksummary.read accounting.reports.trialbalance.read accounting.reports.profitandloss.read accounting.reports.balancesheet.read';
async function world(settings = { clientId: 'CLIENT', clientSecret: 'SECRET_CLIENT' }, appUrl = 'https://bb.example', hostOptions = {}) {
  const host = createFakePluginHost({ pluginId: 'xero', agentSkillIds: ['xero', 'xero-reconciliation'], appUrl, settings, ...hostOptions,
    sdk: { plugins: { callRpc: async () => policyCatalog }, ...hostOptions.sdk } });
  await hostOptions.setup?.(host);
  const calls = []; let mode = 'ok', now = Date.now();
  await plugin(host.bb, { clock: () => now, fetcher: async (url, init) => {
    calls.push({ url: String(url), init });
    if (mode === 'validation' && init.method === 'POST') return Response.json({ Invoices: [{ HasErrors: true, ValidationErrors: [{ Message: 'SECRET_VALIDATION PRIVATE_ACCOUNT' }] }] });
    if (mode === 'failure') throw Object.assign(new Error('SECRET_ACCESS PRIVATE_ACCOUNT'), { code: 'SECRET_CODE', cause: 'SECRET_CAUSE' });
    if (String(url).includes('/connect/token')) return Response.json({ access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH', expires_in: 1800, scope: scopes });
    if (String(url).endsWith('/connections')) return Response.json([{ tenantId: TENANT, tenantName: 'Example organisation', tenantType: 'ORGANISATION' }]);
    if (mode === 'pdf') return new Response('%PDF-1.7\nPRIVATE_ORIGINAL', { headers: { 'content-type': 'application/pdf' } });
    if (String(url).includes('/Organisation')) return Response.json({ Organisations: [{ Name: 'Example organisation' }] });
    return Response.json({ Invoices: [{ InvoiceID: INVOICE, CurrencyRate: .72, CurrencyCode: 'USD', Reference: 'r' }] });
  } });
  const rpc = (method, input = null) => host.harness.behavior.callRpc(method, input);
  return { host, calls, rpc, fail() { mode = 'failure'; }, validation() { mode = 'validation'; }, pdf() { mode = 'pdf'; }, age() { now += 1800_000; },
    selected: () => host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext()),
    async connect() { const { url } = await rpc('beginConnect'); return host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&code=SECRET_CODE'); },
    close: () => host.harness.lifecycle.dispose(),
  };
}

test('stock BB settings, protected client secret, OAuth callback and actual organisation discovery', async () => {
  const w = await world();
  try {
    assert.equal(w.calls.length, 0); assert.equal((await w.rpc('status')).connected, false);
    assert.equal((await w.rpc('status')).redirectUri, 'https://bb.example/api/v1/plugins/xero/http/callback');
    assert.deepEqual((await w.selected()).tools.map(t => t.name), ['xero_list_policy_vaults', 'xero_reconciliation_policy', 'xero_list_tenants', 'xero_list_operations', 'xero_describe_operation', 'xero_read_schema', 'xero_extract_pdf_text', 'xero_ocr_evidence']);
    const response = await w.connect(); assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/settings/plugins/xero');
    assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const status = await w.rpc('status'); assert.equal(status.connected, true); assert.equal(status.organisations[0].tenantName, 'Example organisation');
    assert.equal(status.organisations[0].checkedAt, null); assert.doesNotMatch(JSON.stringify(status), /SECRET/);
    assert.equal((await w.selected()).tools.length, 22); assert.deepEqual((await w.selected()).skills.map(s => s.name ?? s), ['xero', 'xero-reconciliation']);
    await w.rpc('check', { tenantId: TENANT }); assert.ok((await w.rpc('status')).organisations[0].checkedAt);
    assert.equal(w.calls.at(-1).init.method, 'GET');
  } finally { await w.close(); }
});
test('policy setting is agent-accessible without login and shares persisted UI settings without exposing OAuth values', async () => {
  const w = await world();
  const call = async input => {
    const result = await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', input);
    assert.notEqual(result.isError, true); assert.doesNotMatch(JSON.stringify(result), /SECRET|CLIENT/);
    return JSON.parse(result.content[0].text);
  };
  try {
    assert.deepEqual(await call({}), { note: '', reference: null, noteAccess: 'not_checked', vault: null, path: '', configuration: 'no_note' });
    const note = 'mirror-a/Notebooks/Business/Reference/Accounting policies.md';
    const result = await call({ note });
    assert.deepEqual(result.reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Reference/Accounting policies.md' });
    assert.equal(result.noteAccess, 'not_checked'); assert.equal((await call({})).note, note);
    await w.host.harness.behavior.setSettings({ reconciliationPolicyVault: 'mirror-b', reconciliationPolicyNote: 'Policies.md' });
    assert.equal((await call({})).note, 'mirror-b/Policies.md');
    for (const invalid of ['../Policies.md', 'mirror-a/../Policies.md', 'https://example.test/Policies.md']) {
      await assert.rejects(w.host.harness.behavior.setSettings({ reconciliationPolicyNote: invalid }));
      await assert.rejects(w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', { note: invalid }));
      assert.equal((await call({})).note, 'mirror-b/Policies.md');
    }
    await call({ note: '' }); assert.equal((await call({})).reference, null); assert.equal(w.calls.length, 0);
    assert.equal((await w.rpc('status')).configured, true, 'policy writes preserve client settings');
    assert.equal(w.host.harness.sdk.callsTo('plugins.callRpc').length, 1, 'only startup vault discovery; saving never reads or edits a note');
  } finally { await w.close(); }
});
test('vault discovery and paired agent settings resolve a nested logical vault without asking for a full reference', async () => {
  const w = await world();
  const call = async (name, input) => w.host.harness.behavior.callAgentTool(name, input);
  try {
    const listed = JSON.parse((await call('xero_list_policy_vaults', {})).content[0].text);
    assert.equal(listed.incomplete, false); assert.equal(listed.nextPage, null);
    const business = listed.vaults.find(vault => vault.name === 'Business');
    const set = await call('xero_reconciliation_policy', { vault: business.selection, path: 'Areas/Company/Policies.md' });
    assert.notEqual(set.isError, true);
    const saved = JSON.parse(set.content[0].text);
    assert.deepEqual(saved.reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Areas/Company/Policies.md' });
    assert.equal(saved.path, 'Areas/Company/Policies.md'); assert.equal(saved.noteAccess, 'not_checked');
    const bad = await call('xero_reconciliation_policy', { vault: 'unknown', path: 'Policies.md' });
    assert.equal(bad.isError, true);
    assert.equal(JSON.parse((await call('xero_reconciliation_policy', {})).content[0].text).note, saved.note);
    assert.equal(w.calls.length, 0); assert.equal(w.host.harness.sdk.callsTo('plugins.callRpc').length, 1);
  } finally { await w.close(); }
});
test('agent vault choices paginate the same complete catalog offered by Configuration', async () => {
  const vaults = Array.from({ length: 25 }, (_, index) => ({ id: `mirror-${index}`, root: '', name: `Vault ${index}` }));
  const w = await world(undefined, undefined, { sdk: { plugins: { callRpc: async () => ({ vaults, incomplete: false }) } } });
  try {
    const read = async page => JSON.parse((await w.host.harness.behavior.callAgentTool('xero_list_policy_vaults', { page })).content[0].text);
    const first = await read(1), second = await read(first.nextPage);
    assert.equal(first.vaults.length, 20); assert.equal(first.incomplete, false); assert.equal(second.vaults.length, 5); assert.equal(second.nextPage, null);
    assert.equal(new Set([...first.vaults, ...second.vaults].map(v => v.selection)).size, 25);
  } finally { await w.close(); }
});
test('legacy full references migrate to a named vault and relative path while preserving the exact note target', async () => {
  const note = 'mirror-a/Notebooks/Business/Areas/Policies.md';
  const w = await world({ reconciliationPolicyNote: note, clientId: 'CLIENT', clientSecret: 'SECRET_CLIENT' });
  try {
    const result = JSON.parse((await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {})).content[0].text);
    assert.equal(result.note, note); assert.equal(result.vault, 'mirror-a/Notebooks/Business'); assert.equal(result.path, 'Areas/Policies.md');
    assert.equal(result.configuration, 'configured'); assert.equal(w.calls.length, 0); assert.equal((await w.rpc('status')).configured, true);
  } finally { await w.close(); }
});
test('an unavailable legacy vault is retained, while incomplete new paths never become legacy connection IDs after restart', async () => {
  const legacy = 'mirror-a/Notebooks/Business/Policies.md';
  const unavailable = { plugins: { callRpc: async () => { throw new Error('SECRET PRIVATE_VAULT'); } } };
  const w = await world({ reconciliationPolicyNote: legacy }, undefined, { sdk: unavailable });
  try {
    const result = JSON.parse((await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {})).content[0].text);
    assert.equal(result.note, legacy); assert.equal(result.configuration, 'legacy_reference');
    assert.deepEqual(result.reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Policies.md' });
    assert.doesNotMatch(JSON.stringify(w.host.harness.inspection.logEntries), /SECRET|PRIVATE_VAULT/);
  } finally { await w.close(); }
  const fresh = await world({ reconciliationPolicyNote: 'Areas/New policies.md' }, undefined, {
    setup: async host => host.bb.storage.kv.set('policy-setting-v2', { legacyNote: legacy }),
  });
  try {
    const result = JSON.parse((await fresh.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {})).content[0].text);
    assert.equal(result.reference, null); assert.equal(result.configuration, 'choose_vault');
  } finally { await fresh.close(); }
});
test('saved named vault survives unavailable, partial and completely empty discovery without being retargeted', async () => {
  for (const catalog of [null, { vaults: [], incomplete: true }, { vaults: [], incomplete: false }]) {
    const w = await world({ reconciliationPolicyVault: 'mirror-a/Notebooks/Business', reconciliationPolicyNote: 'Policies.md' }, undefined, {
      sdk: { plugins: { callRpc: async () => { if (catalog === null) throw new Error('SECRET PRIVATE_VAULT'); return catalog; } } },
      setup: async host => { await host.bb.storage.kv.set('policy-vaults-v1', policyCatalog.vaults); await host.bb.storage.kv.set('policy-setting-v2', { legacyNote: '' }); },
    });
    try {
      const result = JSON.parse((await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {})).content[0].text);
      assert.deepEqual(result.reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Policies.md' });
      const list = JSON.parse((await w.host.harness.behavior.callAgentTool('xero_list_policy_vaults', {})).content[0].text);
      assert.equal(list.vaults[0].listed, false);
    } finally { await w.close(); }
  }
});
test('a legacy address paired with a different vault is a safe configuration error, never a retargeted read', async () => {
  const legacy = 'mirror-a/Notebooks/Business/PRIVATE_POLICY.md';
  const w = await world({ reconciliationPolicyVault: 'mirror-b', reconciliationPolicyNote: legacy }, undefined, {
    setup: async host => host.bb.storage.kv.set('policy-setting-v2', { legacyNote: legacy }),
  });
  try {
    const result = await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {});
    assert.equal(result.isError, true);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /Xero reconciliation_policy configuration/); assert.doesNotMatch(logs + JSON.stringify(result), /PRIVATE_POLICY/);
    assert.equal(w.calls.length, 0); assert.equal(w.host.harness.sdk.callsTo('plugins.callRpc').length, 1);
  } finally { await w.close(); }
});
test('changing only policy preserves pending sign-in, verified reads and the reference across disconnect', async () => {
  const w = await world();
  try {
    const { url } = await w.rpc('beginConnect');
    await w.host.harness.behavior.setSettings({ reconciliationPolicyVault: 'mirror-a/Notebooks/Business', reconciliationPolicyNote: 'Policies.md' });
    const response = await w.host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&code=SECRET_CODE');
    assert.equal(response.status, 303);
    await w.rpc('check', { tenantId: TENANT }); const before = await w.rpc('status'), calls = w.calls.length;
    const changed = await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', { note: 'mirror-b/Policies.md' });
    assert.notEqual(changed.isError, true);
    const after = await w.rpc('status'); assert.deepEqual(after.scopes, before.scopes); assert.deepEqual(after.organisations, before.organisations);
    assert.equal(after.connected, true); assert.equal(w.calls.length, calls);
    await w.rpc('disconnect');
    const result = await w.host.harness.behavior.callAgentTool('xero_reconciliation_policy', {});
    assert.equal(JSON.parse(result.content[0].text).note, 'mirror-b/Policies.md');
  } finally { await w.close(); }
});
test('policy storage failures are bounded and uncertain setting writes are not retried', async () => {
  const host = createFakePluginHost({ pluginId: 'xero', agentSkillIds: ['xero', 'xero-reconciliation'], sdk: { plugins: { callRpc: async () => policyCatalog } } });
  const define = host.bb.settings.define.bind(host.bb.settings); let failRead = false, failWrite = false, writes = 0;
  host.bb.settings.define = descriptors => {
    const handle = define(descriptors);
    return { ...handle, get: async () => {
      if (failRead) throw new Error('SECRET PRIVATE_NOTE');
      return handle.get();
    }, experimental_set: async values => {
      writes++; const result = await handle.experimental_set(values);
      if (failWrite) throw new Error('SECRET PRIVATE_NOTE');
      return result;
    } };
  };
  await plugin(host.bb);
  try {
    failRead = true;
    let result = await host.harness.behavior.callAgentTool('xero_reconciliation_policy', {});
    assert.equal(result.isError, true); failRead = false; failWrite = true;
    result = await host.harness.behavior.callAgentTool('xero_reconciliation_policy', { vault: 'mirror-b', path: 'Private policy.md' });
    assert.equal(result.isError, true); assert.equal(writes, 1);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /Xero reconciliation_policy storage/); assert.doesNotMatch(logs + JSON.stringify(result), /SECRET|PRIVATE_NOTE|Private policy/);
    failWrite = false;
    result = await host.harness.behavior.callAgentTool('xero_reconciliation_policy', {});
    assert.equal(JSON.parse(result.content[0].text).note, 'mirror-b/Private policy.md'); assert.equal(writes, 1);
  } finally { await host.harness.lifecycle.dispose(); }
});
test('failed callback has a safe recovery link and never reflects callback data', async () => {
  const w = await world();
  try {
    const response = await w.host.harness.behavior.fetchHttp('GET', '/callback?state=SECRET_STATE&code=SECRET_CODE&error=PRIVATE_MESSAGE');
    assert.equal(response.status, 400); const body = await response.text();
    assert.match(body, /Back to Xero settings/); assert.doesNotMatch(body, /SECRET|PRIVATE_MESSAGE/);
    assert.doesNotMatch(JSON.stringify(w.host.harness.inspection.logEntries), /SECRET|PRIVATE_MESSAGE/);
    assert.match(JSON.stringify(w.host.harness.inspection.logEntries), /oauth_callback oauth_state/);
  } finally { await w.close(); }
});
test('failed read after connection produces safe attributable diagnostics, not empty success', async () => {
  const w = await world();
  try {
    await w.connect(); w.fail();
    const result = await w.host.harness.behavior.callAgentTool('xero_read_invoice', { tenantId: TENANT, invoiceId: INVOICE });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /Could not reach Xero/);
    await assert.rejects(w.rpc('check', { tenantId: TENANT }), /Could not reach Xero/);
    const log = JSON.stringify(w.host.harness.inspection.logEntries); assert.match(log, /Xero accounting_read transport/);
    assert.doesNotMatch(log + JSON.stringify(result), /SECRET|PRIVATE_ACCOUNT|PRIVATE_MESSAGE/);
  } finally { await w.close(); }
});
test('OAuth exchange, token refresh and provider-result failures log only their bounded boundary', async () => {
  const oauth = await world();
  try {
    oauth.fail(); assert.equal((await oauth.connect()).status, 400);
    const logs = JSON.stringify(oauth.host.harness.inspection.logEntries);
    assert.match(logs, /Xero oauth_exchange transport/); assert.doesNotMatch(logs, /SECRET|PRIVATE_ACCOUNT/);
  } finally { await oauth.close(); }
  const refresh = await world();
  try {
    await refresh.connect(); refresh.age(); refresh.fail();
    await assert.rejects(refresh.rpc('refresh'));
    const logs = JSON.stringify(refresh.host.harness.inspection.logEntries);
    assert.match(logs, /Xero token_refresh transport/); assert.doesNotMatch(logs, /SECRET|PRIVATE_ACCOUNT/);
  } finally { await refresh.close(); }
  const validation = await world();
  try {
    await validation.connect(); validation.validation();
    const result = await validation.host.harness.behavior.callAgentTool('xero_update_invoice', { tenantId: TENANT, invoiceId: INVOICE, invoice: { Reference: 'Requested edit' }, idempotencyKey: '55555555-5555-4555-8555-555555555555' });
    assert.equal(result.isError, true);
    const logs = JSON.stringify(validation.host.harness.inspection.logEntries);
    assert.match(logs, /Xero accounting_result provider_result/); assert.doesNotMatch(logs + JSON.stringify(result), /SECRET|PRIVATE_ACCOUNT|Requested edit/);
  } finally { await validation.close(); }
});
test('discovery works without login, and saving requested access does not upgrade or reconnect the existing grant', async () => {
  const w = await world();
  try {
    const discover = await w.host.harness.behavior.callAgentTool('xero_list_operations', { api: 'accounting', search: 'email', page: 1, pageSize: 20 });
    assert.match(discover.content[0].text, /emailInvoice/); assert.equal(w.calls.length, 0);
    await w.connect(); const calls = w.calls.length, before = (await w.rpc('status')).scopes;
    await w.host.harness.behavior.setSettings({ additionalScopes: 'files accounting.contacts' });
    const status = await w.rpc('status'); assert.deepEqual(status.scopes, before); assert.deepEqual(status.missingScopes, ['files', 'accounting.contacts']); assert.equal(w.calls.length, calls);
    const { url } = await w.rpc('beginConnect'); assert.ok(new URL(url).searchParams.get('scope').includes('files'));
    await w.host.harness.behavior.setSettings({ enableAppStore: true }); assert.equal(w.calls.length, calls, 'billing enablement requests no token by itself');
  } finally { await w.close(); }
});
test('draft-only stops catalog and raw invoice email before authorization or Xero requests', async () => {
  let draftOnly = false;
  const w = await world(undefined, undefined, { sdk: { plugins: { callRpc: async ({ pluginId }) =>
    pluginId === 'pa-mode' ? { draftOnly } : policyCatalog,
  } } });
  try {
    await w.connect();
    const use = input => w.host.harness.behavior.callAgentTool('xero_request', { tenantId: TENANT, ...input });
    const send = { operationId: 'emailInvoice', parameters: { InvoiceID: INVOICE }, body: {} };
    assert.notEqual((await use(send)).isError, true);
    draftOnly = true;
    w.age();
    w.calls.length = 0;
    for (const input of [
      send,
      { path: `/Invoices/${INVOICE}/Email`, method: 'POST', body: {} },
      { path: '/invoices/{id}/%45mail/', pathParameters: { id: INVOICE }, method: 'POST', body: { ignored: 'PRIVATE_EMAIL_VALUE' } },
    ]) {
      const blocked = await use(input);
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /Review and send the invoice manually in Xero/);
    }
    assert.deepEqual(w.calls, []);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /email_dispatch draft_only/);
    assert.doesNotMatch(logs, /SECRET|PRIVATE_EMAIL_VALUE/);
    assert.notEqual((await use({ path: `/Invoices/${INVOICE}`, method: 'GET' })).isError, true);
  } finally { await w.close(); }
});
test('general API partial results expose a bounded receipt and safe diagnostics without raw provider errors', async () => {
  const w = await world();
  try {
    await w.connect(); w.validation();
    const result = await w.host.harness.behavior.callAgentTool('xero_request', { tenantId: TENANT, path: '/Invoices', method: 'POST', body: {} });
    assert.equal(result.isError, true); const message = JSON.parse(result.content[0].text); assert.ok(message.receipt.partialPossible);
    assert.match(JSON.stringify(w.host.harness.inspection.logEntries), /Xero api_result provider_result/);
    assert.doesNotMatch(result.content[0].text + JSON.stringify(w.host.harness.inspection.logEntries), /SECRET|PRIVATE_ACCOUNT/);
  } finally { await w.close(); }
});
test('generic read/write/application failures keep their boundary and uncertain write keys without private provider content', async () => {
  const w = await world();
  try {
    await w.connect(); await w.host.harness.behavior.setSettings({ enableAppStore: true }); w.fail();
    for (const input of [{ tenantId: TENANT, path: '/Invoices' }, { tenantId: TENANT, path: '/Invoices', method: 'POST', body: { Private: 'BODY_SENTINEL' } }, { api: 'app-store', operationId: 'getSubscription', parameters: { subscriptionId: INVOICE } }]) {
      const result = await w.host.harness.behavior.callAgentTool('xero_request', input); assert.equal(result.isError, true); assert.doesNotMatch(JSON.stringify(result), /SECRET|PRIVATE_ACCOUNT|BODY_SENTINEL/);
      if (input.method === 'POST') assert.ok(JSON.parse(result.content[0].text).receipt.idempotencyKey);
    }
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    for (const stage of ['api_read', 'api_write', 'application_token']) assert.match(logs, new RegExp('Xero ' + stage + ' transport'));
    assert.doesNotMatch(logs, /SECRET|PRIVATE_ACCOUNT|BODY_SENTINEL/);
  } finally { await w.close(); }
});
test('built handlers save original downloads using the current BB-server thread storage, without binary text in the result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xero-host-download-')), locations = [];
  const w = await world(undefined, undefined, { sdk: { system: { config: async () => ({ primaryHostId: 'host-fixture' }) }, threads: { storageLocation: async input => { locations.push(input); return { hostId: 'host-fixture', storageRootPath: root }; } } } });
  try {
    await w.connect(); w.pdf();
    const result = await w.host.harness.behavior.callAgentTool('xero_request', { tenantId: TENANT, operationId: 'getInvoiceAsPdf', parameters: { InvoiceID: INVOICE }, downloadName: 'invoice.pdf' });
    assert.notEqual(result.isError, true); const saved = JSON.parse(result.content[0].text).download;
    assert.equal(saved.source.threadId, locations[0].threadId); assert.equal(saved.source.host, 'bb-server');
    assert.equal(await readFile(join(root, saved.source.path), 'utf8'), '%PDF-1.7\nPRIVATE_ORIGINAL');
    assert.doesNotMatch(result.content[0].text, /PRIVATE_ORIGINAL|SECRET/);
  } finally { await w.close(); await rm(root, { recursive: true, force: true }); }
});
test('disconnect removes only plugin connection and pending authorization, not provider records', async () => {
  const w = await world();
  try {
    await w.connect(); const { url } = await w.rpc('beginConnect'); const count = w.calls.length, rpcCount = w.host.harness.sdk.callsTo('plugins.callRpc').length;
    await w.rpc('disconnect'); assert.equal((await w.rpc('status')).connected, false); assert.equal(w.calls.length, count);
    const response = await w.host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&code=SECRET_CODE');
    assert.equal(response.status, 400); assert.equal((await w.rpc('status')).connected, false);
    assert.equal(w.host.harness.sdk.callsTo('plugins.callRpc').length, rpcCount, 'disconnect calls no other integration');
  } finally { await w.close(); }
});
test('missing client configuration and insecure remote callback fail before network', async () => {
  for (const [settings, url] of [[{}, 'https://bb.example'], [{ clientId: 'CLIENT', clientSecret: 'SECRET' }, 'http://remote.example']]) {
    const w = await world(settings, url);
    try { assert.equal((await w.rpc('status')).configured, false); await assert.rejects(w.rpc('beginConnect')); assert.equal(w.calls.length, 0); }
    finally { await w.close(); }
  }
});
test('general API tool forwards explicit writes without extra approval but still rejects cross-origin paths', async () => {
  const w = await world();
  try {
    await w.connect(); const n = w.calls.length;
    const write = await w.host.harness.behavior.callAgentTool('xero_request', { tenantId: TENANT, path: '/Accounts', method: 'POST', body: {} });
    assert.notEqual(write.isError, true); assert.equal(w.calls.at(-1).init.method, 'POST'); assert.equal(w.calls.at(-1).init.body, '{}');
    assert.deepEqual(w.host.harness.inspection.pendingInteractions, []);
    const result = await w.host.harness.behavior.callAgentTool('xero_request', { tenantId: TENANT, path: 'https://evil.example' });
    assert.equal(result.isError, true); assert.equal(w.calls.length, n + 1);
  } finally { await w.close(); }
});
test('evidence and PDF text tools run through the built handler with thread storage and bounded diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xero-host-evidence-')), outside = await mkdtemp(join(tmpdir(), 'xero-host-outside-'));
  const w = await world(undefined, undefined, { sdk: { system: { config: async () => ({ primaryHostId: 'host-fixture' }) }, threads: { storageLocation: async () => ({ hostId: 'host-fixture', storageRootPath: root }) } } });
  try {
    await w.connect();
    const input = { tenantId: TENANT, source: { provider: 'gmail', account: 'books@example.test', emailId: 'PRIVATE_MESSAGE_ID', readTool: 'gworkspace_get_gmail_message_content' },
      from: 'Acme Workshop <billing@acme.example>', to: 'books@example.test', date: '2026-12-01', subject: 'Receipt', messageId: '<r@acme.example>', bodyText: 'PRIVATE_RECEIPT_BODY Total CAD 105.00', bodyCoverage: 'complete_message_text' };
    const saved = await w.host.harness.behavior.callAgentTool('xero_attach_email_evidence', input);
    assert.notEqual(saved.isError, true); const result = JSON.parse(saved.content[0].text);
    assert.equal(result.uploaded, false); assert.ok(result.saved.filePath.startsWith(root));
    const extracted = await w.host.harness.behavior.callAgentTool('xero_extract_pdf_text', { filePath: result.saved.filePath });
    assert.match(extracted.content[0].text, /COPY OF EMAIL RECEIPT/); assert.match(extracted.content[0].text, /PRIVATE_RECEIPT_BODY/);
    await writeFile(join(outside, 'other.pdf'), '%PDF-1.7 PRIVATE_OUTSIDE');
    const refused = await w.host.harness.behavior.callAgentTool('xero_extract_pdf_text', { filePath: join(outside, 'other.pdf') });
    assert.equal(refused.isError, true); assert.match(refused.content[0].text, /this thread’s BB-server storage/);
    w.fail();
    const failed = await w.host.harness.behavior.callAgentTool('xero_attach_email_evidence', { ...input, invoiceId: INVOICE, idempotencyKey: '55555555-5555-4555-8555-555555555555' });
    assert.equal(failed.isError, true);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /Xero pdf_extract input/); assert.match(logs, /Xero accounting_read transport/);
    assert.doesNotMatch(logs, /PRIVATE|SECRET|acme\.example|books@example|xero-host-/);
  } finally { await w.close(); await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('built OCR tool confines local reads and logs only fixed failure categories', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'xero-host-ocr-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'current'), outside = join(fixture, 'other'), bin = join(fixture, 'bin');
  await Promise.all([mkdir(root), mkdir(outside), mkdir(bin)]);
  const w = await world(undefined, undefined, { sdk: { system: { config: async () => ({ primaryHostId: 'host-fixture' }) },
    threads: { storageLocation: async () => ({ hostId: 'host-fixture', storageRootPath: root }) } } });
  t.after(() => w.close());
  const call = filePath => w.host.harness.behavior.callAgentTool('xero_ocr_evidence', { filePath });
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000006400000064080000000000000000', 'hex');
  const receipt = join(root, 'PRIVATE_SOURCE ; receipt.png'), otherReceipt = join(outside, 'PRIVATE_OTHER.png');
  await Promise.all([writeFile(receipt, png), writeFile(otherReceipt, png)]);
  const symbolic = join(root, 'symlink.png'), hard = join(root, 'hardlink.png');
  await symlink(otherReceipt, symbolic);
  await link(otherReceipt, hard);
  const huge = join(root, 'huge.png');
  await writeFile(huge, png);
  await truncate(huge, 20 * 1024 * 1024 + 1);
  for (const file of [otherReceipt, symbolic, hard, huge, root]) {
    const rejected = await call(file);
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(rejected.content[0].text, /PRIVATE|xero-host-ocr/);
  }
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = bin;
    const unavailable = JSON.parse((await call(receipt)).content[0].text);
    assert.equal(unavailable.status, 'ocr_unavailable');
    assert.equal(unavailable.reason, 'tesseract_missing');
    await writeFile(join(bin, 'tesseract'), '#!' + process.execPath + '\n' +
      'console.error("SECRET_NATIVE PRIVATE_OCR_CONTENT"); process.exit(1)', { mode: 0o700 });
    const failure = await call(receipt);
    assert.equal(failure.isError, true);
    assert.doesNotMatch(failure.content[0].text, /SECRET|PRIVATE|xero-host-ocr/);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  const logs = JSON.stringify(w.host.harness.inspection.logEntries);
  assert.match(logs, /Xero file_transfer input/);
  assert.match(logs, /Xero evidence_ocr tesseract_missing/);
  assert.match(logs, /Xero evidence_ocr ocr_failed/);
  assert.doesNotMatch(logs, /SECRET|PRIVATE|xero-host-ocr/);
  assert.equal(w.calls.length, 0);
});
