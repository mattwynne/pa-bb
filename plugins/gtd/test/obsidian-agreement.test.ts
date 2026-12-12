import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { cases, needsDesktop, runCase, type Result } from './obsidian-agreement/cases.ts';
import { assertNoNetwork, realSide, standInSide, type Side } from './obsidian-agreement/harness.ts';

/**
 * Plan 070: GTD's stand-in for the Obsidian plugin answers as the real plugin does, for every call GTD makes and the
 * cases GTD's behaviour depends on. A difference fails unless it is pinned, with both answers and the reason it cannot
 * matter to GTD, in `obsidian-agreement/pins.json`; a pinned difference that changes fails too.
 *
 * Calls the real plugin answers through Obsidian Desktop are not compared: the stand-in's answers to them are pinned,
 * and Plan 070 lists them as unchecked.
 */
type Pin = { reason: string; standIn: Result; real: Result };
type Pins = { differences: Record<string, Pin>; standInOnly: Record<string, Result> };
const pinsPath = new URL('./obsidian-agreement/pins.json', import.meta.url);
const pins: Pins = JSON.parse(readFileSync(pinsPath, 'utf8'));
/** Set to a file path to write every case's two results there, for reviewing pins. */
const record = process.env.PA_GTD_AGREEMENT_RECORD;
const recorded: Record<string, { desktop: boolean; standIn: Result; real?: Result }> = {};

describe('GTD\'s stand-in agrees with the Obsidian plugin', () => {
  let standIn: Side, real: Side;
  const routed = new Map<string, boolean>();
  before(async () => {
    for (const c of cases) routed.set(c.id, await needsDesktop(c));
    standIn = await standInSide();
    real = await realSide();
  });
  after(async () => {
    await standIn?.dispose(); await real?.dispose();
    if (record) writeFileSync(record, JSON.stringify(recorded, null, 1));
    const skipped = cases.filter(c => routed.get(c.id)).length;
    console.log(`Not compared with the real plugin: vaultInventory, inventoryRevision, movePath and one-property writeProperties (${skipped} cases), which it answers through Obsidian Desktop. The stand-in's answers to them are pinned; Plan 070 lists them as unchecked.`);
    assertNoNetwork();
  });
  for (const c of cases) it(c.id, async () => {
    const ops = new Map<string, string>();
    if (routed.get(c.id)) {
      // The pause lets a Desktop-routed change settle, as Desktop's watcher would need; kept so the pinned answers hold.
      const ours = await runCase(standIn, c, ops, 400);
      recorded[c.id] = { desktop: true, standIn: ours };
      assert.deepEqual(ours, pins.standInOnly[c.id], `The stand-in's answers to ${c.id}, not compared with the real plugin, changed from those pinned`);
      return;
    }
    const ours = await runCase(standIn, c, ops, 0);
    const theirs = await runCase(real, c, ops, 0);
    recorded[c.id] = { desktop: false, standIn: ours, real: theirs };
    const pin = pins.differences[c.id];
    if (JSON.stringify(ours) === JSON.stringify(theirs)) {
      assert.equal(pin, undefined, `${c.id} is pinned as a known difference but the stand-in now agrees: remove the pin`);
      return;
    }
    assert.ok(pin, `The stand-in differs from the real Obsidian plugin in ${c.id}:\n stand-in: ${JSON.stringify(ours)}\n real:     ${JSON.stringify(theirs)}`);
    assert.deepEqual({ standIn: ours, real: theirs }, { standIn: pin.standIn, real: pin.real }, `The known difference in ${c.id} changed`);
  });
});
