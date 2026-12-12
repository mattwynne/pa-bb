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
 * Calls the real plugin answers through Obsidian Desktop are compared only by `npm run test:obsidian-desktop`, with a
 * Desktop named; here the stand-in's answers to them are pinned.
 */
type Pin = { reason: string; standIn: Result; real: Result };
type Pins = { differences: Record<string, Pin>; desktopDifferences: Record<string, Pin>; standInOnly: Record<string, Result> };
const pinsPath = new URL('./obsidian-agreement/pins.json', import.meta.url);
const pins: Pins = JSON.parse(readFileSync(pinsPath, 'utf8'));
const desktopRun = process.env.PA_GTD_AGREEMENT_DESKTOP === '1';
const desktop = desktopRun ? { binary: process.env.PA_OBSIDIAN_TEST_DESKTOP ?? '', cli: process.env.PA_OBSIDIAN_TEST_CLI ?? '' } : undefined;
/** Set to a file path to write every case's two results there, for reviewing pins. */
const record = process.env.PA_GTD_AGREEMENT_RECORD;
const recorded: Record<string, { desktop: boolean; standIn: Result; real?: Result }> = {};

describe(desktopRun ? 'GTD\'s stand-in agrees with Obsidian through Desktop' : 'GTD\'s stand-in agrees with the Obsidian plugin', () => {
  let standIn: Side, real: Side;
  const routed = new Map<string, boolean>();
  before(async () => {
    if (desktopRun && (!desktop!.binary || !desktop!.cli))
      throw new Error('Name Obsidian Desktop with PA_OBSIDIAN_TEST_DESKTOP and PA_OBSIDIAN_TEST_CLI to run the Desktop comparison.');
    for (const c of cases) routed.set(c.id, await needsDesktop(c));
    standIn = await standInSide();
    real = await realSide(desktop);
  });
  after(async () => {
    await standIn?.dispose(); await real?.dispose();
    if (record) writeFileSync(record, JSON.stringify(recorded, null, 1));
    const skipped = cases.filter(c => routed.get(c.id)).length;
    if (!desktopRun) console.log(`Not compared with the real plugin in this run: vaultInventory, inventoryRevision, movePath and one-property writeProperties (${skipped} cases), which go through Obsidian Desktop. Run npm run test:obsidian-desktop with a Desktop named.`);
    assertNoNetwork();
  });
  for (const c of cases) it(c.id, async () => {
    const throughDesktop = routed.get(c.id)!;
    const ops = new Map<string, string>();
    const settle = throughDesktop ? 400 : 0;
    if (throughDesktop && !desktopRun) {
      const ours = await runCase(standIn, c, ops, settle);
      recorded[c.id] = { desktop: true, standIn: ours };
      assert.deepEqual(ours, pins.standInOnly[c.id], `The stand-in's answers to ${c.id}, not compared here, changed from those pinned`);
      return;
    }
    if (desktopRun && !throughDesktop) return;
    const ours = await runCase(standIn, c, ops, settle);
    const theirs = await runCase(real, c, ops, settle);
    recorded[c.id] = { desktop: throughDesktop, standIn: ours, real: theirs };
    const pin = (desktopRun ? pins.desktopDifferences : pins.differences)[c.id];
    if (JSON.stringify(ours) === JSON.stringify(theirs)) {
      assert.equal(pin, undefined, `${c.id} is pinned as a known difference but the stand-in now agrees: remove the pin`);
      return;
    }
    assert.ok(pin, `The stand-in differs from the real Obsidian plugin in ${c.id}:\n stand-in: ${JSON.stringify(ours)}\n real:     ${JSON.stringify(theirs)}`);
    assert.deepEqual({ standIn: ours, real: theirs }, { standIn: pin.standIn, real: pin.real }, `The known difference in ${c.id} changed`);
  });
});
