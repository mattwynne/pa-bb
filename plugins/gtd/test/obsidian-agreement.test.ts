import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { cases, needsDesktop, runCase, type Result } from './obsidian-agreement/cases.ts';
import { assertNoNetwork, missingObsidianDependencies, obsidianDependenciesMessage, realSide, standInSide, type Side } from './obsidian-agreement/harness.ts';
import { refusals, replyChecks } from './obsidian-agreement/reply-checks.ts';
import { variants } from './obsidian-agreement/variants.ts';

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
/**
 * The real plugin loads only from a full install of the Obsidian plugin's packages. Without one, this file is a single
 * failing test that says what to install, rather than a module-not-found error from inside the Obsidian plugin.
 */
const missing = missingObsidianDependencies();
let rpcContract: typeof import('./obsidian-agreement/real-plugin.mjs').rpcContract = {};
if (!missing.length) ({ rpcContract } = await import('./obsidian-agreement/real-plugin.mjs'));
/** Set to a file path to write every case's two results there, for reviewing pins. */
const record = process.env.PA_GTD_AGREEMENT_RECORD;
const recorded: Record<string, { desktop: boolean; standIn: Result; real?: Result }> = {};
/** Every answer each side gave, by call, to try GTD's checks on what else the contract allows. */
const answers: { side: string; id: string; call: string; input: unknown; value: unknown }[] = [];
/**
 * GTD's own checks are stricter than the Obsidian plugin's contract in five places, on purpose (Plan 071). Each is
 * named here, with the answer fields that meet it and exactly what its check refuses, so a reader does not "fix" it;
 * the contract-driven check below accepts these refusals and nothing else.
 */
type Answer = Record<string, any>;
const deliberate: { call: string; fields: string[]; refusals: string[]; reason: string;
  /** For a check the field-by-field variants cannot reach: an answer the contract allows that the check refuses. */
  example?: (answer: Answer, input: Answer) => Answer }[] = [
  { call: 'noteEvidence', fields: ['sectionMissing', 'sectionNewline'], refusals: ['noteSnapshot refuses (answer)'],
    reason: 'A missing TODO section is read with the line ending the plugin would write it with; the plugin always sends sectionNewline with sectionMissing.' },
  { call: 'noteEvidence', fields: ['section'], refusals: ['noteSnapshot refuses section', 'checkedSectionEvidence refuses section'],
    reason: 'GTD reads a section only when it names one; the plugin always sends the section it was asked for, or refuses.' },
  { call: 'gtdOwnershipEvidence', fields: ['areaIdentityExclusions'], refusals: ['areaGuardEvidence refuses areaIdentityExclusions'],
    reason: 'GTD asks for Area identity exclusions; a plugin that does not confirm them is too old to guard Area notes.' },
  { call: 'vaultInventory', fields: ['source'], refusals: ['inventorySchema refuses source.failure'],
    reason: 'GTD keeps a source\'s phase to 64 characters and its failure to 128, as its own model does; iCloud\'s failures are short codes.',
    example: answer => ({ ...answer, source: { ...answer.source, failure: 'x'.repeat(129) } }) },
  { call: 'replayLocalMutation', fields: ['outcome'], refusals: ['sectionSaveResult refuses outcome, (answer)'],
    reason: 'GTD replays only TODO sections, which never answer with a move\'s shape.',
    example: (answer, input) => ({ vaultId: input.vaultId, path: input.path, destination: 'Projects/Elsewhere.md',
      operationId: answer.operationId, outcome: 'moved_locally_pending_sync' }) },
];
/** The deliberate check, if any, that a refusal of an answer differing in one top-level field is: by the field and the exact refusal. */
const known = (call: string, field: string, refusal: string) => deliberate.find(d => d.call === call &&
  d.fields.includes(field) && d.refusals.includes(refusal));

if (missing.length) it('has the Obsidian plugin\'s dev dependencies to run it', () => assert.fail(obsidianDependenciesMessage(missing)));
else describe('GTD\'s stand-in agrees with the Obsidian plugin', () => {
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
    // GTD's own checks accept every answer either side gives, as GTD's callers apply them (Plan 071).
    const refused: string[] = [];
    const answered = (side: string) => (call: string, input: unknown, value: unknown) => {
      answers.push({ side, id: c.id, call, input, value });
      for (const refusal of refusals(call, input, value)) refused.push(`${side} ${call}: ${refusal}`);
    };
    await compare(c, ops, answered);
    assert.deepEqual(refused, [], `GTD's own checks refuse answers in ${c.id}`);
  });
  async function compare(c: (typeof cases)[number], ops: Map<string, string>, answered: (side: string) => Parameters<typeof runCase>[4]) {
    if (routed.get(c.id)) {
      // The pause lets a Desktop-routed change settle, as Desktop's watcher would need; kept so the pinned answers hold.
      const ours = await runCase(standIn, c, ops, 400, answered('stand-in'));
      recorded[c.id] = { desktop: true, standIn: ours };
      assert.deepEqual(ours, pins.standInOnly[c.id], `The stand-in's answers to ${c.id}, not compared with the real plugin, changed from those pinned`);
      return;
    }
    const ours = await runCase(standIn, c, ops, 0, answered('stand-in'));
    const theirs = await runCase(real, c, ops, 0, answered('real'));
    recorded[c.id] = { desktop: false, standIn: ours, real: theirs };
    const pin = pins.differences[c.id];
    if (JSON.stringify(ours) === JSON.stringify(theirs)) {
      assert.equal(pin, undefined, `${c.id} is pinned as a known difference but the stand-in now agrees: remove the pin`);
      return;
    }
    assert.ok(pin, `The stand-in differs from the real Obsidian plugin in ${c.id}:\n stand-in: ${JSON.stringify(ours)}\n real:     ${JSON.stringify(theirs)}`);
    assert.deepEqual({ standIn: ours, real: theirs }, { standIn: pin.standIn, real: pin.real }, `The known difference in ${c.id} changed`);
  }
  // Answers the contract allows that no case met, made from each answer a side gave: each other choice of each top-level
  // enum or literal field, and each optional top-level field left out. Nested fields, null for a nullable field, other
  // booleans and string lengths are not varied; the deliberate checks the variants cannot reach have an example each.
  // GTD's checks accept them all but the deliberate five (Plan 071).
  it('GTD\'s own checks accept each variant of the answers given that the Obsidian plugin\'s contract allows, but five deliberate ones', () => {
    const refused = new Set<string>(), met = new Set<string>(), metDeliberate = new Set<(typeof deliberate)[number]>();
    for (const { call, input, value } of answers) {
      const contract = rpcContract[call]?.output;
      assert.ok(contract, `The Obsidian plugin's contract has no ${call}`);
      met.add(call);
      for (const variant of variants(contract, value))
        for (const refusal of refusals(call, input, variant.answer)) {
          const check = known(call, variant.field, refusal);
          if (check) metDeliberate.add(check); else refused.add(`${call} ${variant.field}=${JSON.stringify(variant.value)}: ${refusal}`);
        }
      for (const d of deliberate) if (d.call === call && d.example) {
        const example = d.example(value as Answer, input as Answer);
        assert.ok(contract.safeParse(example).success, `The contract no longer allows the example of ${d.call} ${d.fields.join('/')}`);
        const found = refusals(call, input, example);
        if (found.length && found.every(refusal => d.refusals.includes(refusal))) metDeliberate.add(d);
        else refused.add(`${call} example: ${found.join('; ') || 'accepted'}`);
      }
    }
    assert.deepEqual([...refused].sort(), []);
    // Each deliberate check still refuses something the contract allows; one that no longer does is no longer stricter.
    assert.deepEqual(deliberate.filter(d => !metDeliberate.has(d)).map(d => `${d.call} ${d.fields.join('/')}`), []);
    // Every call GTD makes has a check and was met by a case.
    for (const call of ['noteEvidence', 'noteSaveReceipt', 'readNoteSection', 'readSectionTask', 'writeNoteSection', 'replayLocalMutation', 'createNote',
      'createFolder', 'movePath', 'writeProperties', 'savePersonBio', 'savePersonAvatar', 'readPerson', 'vaultInventory', 'inventoryRevision',
      'gtdOwnershipScope', 'gtdOwnershipEvidence', 'vaultLocations']) {
      assert.ok(replyChecks(call, {}), call);
      assert.ok(met.has(call), `No case met ${call}`);
    }
  });
});
