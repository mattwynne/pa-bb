import assert from 'node:assert/strict';
import test from 'node:test';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection } from '../application/action-delivery.ts';
import type { BoundAction } from '../domain/action.ts';

test('delivery requires the exact action effect and saved baseline', () => {
  const action: BoundAction = { id: 'act-1', title: 'Paint', status: 'done', contexts: ['Studio'] };
  const effect = { actionId: action.id, values: { status: action.status } };
  assert.equal(actionEffectOutcome(effect, [action], true), 'applied');
  assert.equal(actionEffectOutcome(effect, [action], false), 'unchanged');
  assert.equal(actionEffectOutcome(effect, [{ ...action, status: 'todo' }], true), 'needs_attention');
  assert.equal(actionEffectOutcome(effect, [{ ...action, id: 'replacement' }], true), 'needs_attention');
  assert.equal(actionEffectOutcome({ actionId: action.id, values: null }, [], true), 'applied');
  assert.equal(hasActionProjection([action], [{ ...action }]), false);
  assert.equal(hasActionProjection([action], [{ ...action, id: 'replacement' }]), true);
});

test('checked receipts require the prior hash and evidence of a distinct saved revision', () => {
  const saved = { receipt: 'saved_locally_pending_sync', receiptHash: 'after', receiptPreviousHash: 'before' };
  assert.deepEqual(checkedSaveOutcome('before', saved), { state: 'saved', hash: 'after' });
  assert.deepEqual(checkedSaveOutcome('before', { ...saved, receiptHash: 'before' }), { state: 'unresolved' });
  assert.deepEqual(checkedSaveOutcome('different', saved), { state: 'unresolved' });
  assert.deepEqual(checkedSaveOutcome('before', { receipt: null }), { state: 'unresolved' });
  assert.deepEqual(checkedSaveOutcome('before', { ...saved, receipt: 'not_saved' }), { state: 'refused' });
});
