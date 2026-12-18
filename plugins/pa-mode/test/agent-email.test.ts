import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { agentEmailTool, allowSending, approvalRenderer, registerAgentEmailPolicy } from '../agent-email.ts';

test('Settings and the tool share state, and the tool requires owner confirmation to re-enable sends', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'pa-mode' });
  registerAgentEmailPolicy(bb);
  const call = async (args: object) => {
    const result = await harness.behavior.callAgentTool(agentEmailTool, args);
    assert.equal(typeof result, 'string');
    return JSON.parse(result as string);
  };
  const read = () => harness.behavior.callRpc('agentEmailPolicy', null);
  const requested = async () => {
    for (let i = 0; i < 10 && !harness.inspection.pendingInteractions.length; i++) await setImmediate();
    const request = harness.inspection.pendingInteractions[0];
    assert.equal(request?.rendererId, approvalRenderer);
    return request.id;
  };
  try {
    assert.deepEqual(await read(), { draftOnly: false });
    await harness.behavior.setSettings({ draftOnlyAgentEmail: true });
    assert.deepEqual(await call({}), { draftOnly: true });
    const skipped = call({ draftOnly: false });
    harness.behavior.cancelInteraction(await requested());
    assert.deepEqual(await skipped, { draftOnly: true, outcome: 'not_approved' });
    const stale = call({ draftOnly: false });
    const staleId = await requested();
    await harness.behavior.setSettings({ draftOnlyAgentEmail: false });
    await harness.behavior.setSettings({ draftOnlyAgentEmail: true });
    harness.behavior.submitInteraction(staleId, allowSending);
    assert.deepEqual(await stale, { draftOnly: true, outcome: 'setting_changed' });
    const approved = call({ draftOnly: false });
    assert.deepEqual(await read(), { draftOnly: true });
    harness.behavior.submitInteraction(await requested(), allowSending);
    assert.deepEqual(await approved, { draftOnly: false });
    assert.deepEqual(await read(), { draftOnly: false });
    assert.deepEqual(await call({ draftOnly: true }), { draftOnly: true });
    assert.deepEqual(await read(), { draftOnly: true });
  } finally { await harness.lifecycle.dispose(); }
});
