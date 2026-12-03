import { providerPath, vaultScope } from './vaults.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { analyzeWithClaude, ScoutError } from './claude-scout.ts';
import { archiveOutcome, calendarSuggestion, correctionOptions, destination, evidence, folders, original, source, standing, suggestedTarget } from './review-contract.ts';
import { relatedMatches } from './related-contract.ts';
import { calendarEvent } from './reference-calendar-contract.ts';
import { addDays, vancouverMidnight } from './vancouver.ts';
import type { CaptureOutcome } from './review-state.ts';
import { inspectSubscription } from './subscriptions.ts';
import type { ReviewPorts } from './review.ts';

const entries = z.array(z.object({ id: z.string(), title: z.string(), areaIds: z.array(z.string()).max(8).optional(), areaId: z.string().optional(), status: z.enum(['active', 'deferred', 'someday', 'done']).optional() }));
const projectPage = z.object({ source: z.object({ id: z.string() }), projects: entries, nextCursor: z.string().nullable().optional(),
  coverage: z.string() });
const areaPage = z.object({ source: z.object({ id: z.string() }), areas: entries, nextCursor: z.string().nullable().optional(),
  coverage: z.string() });
const saveOutcome = z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']);
const captureResult = z.object({ outcome: z.enum([...saveOutcome.options, 'unchanged']),
  reason: z.enum(['changed', 'invalid_section', 'missing_action', 'unavailable']).optional() });
const receiptEvidence = z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/), receipt: saveOutcome.nullable(), properties: z.record(z.string(), z.unknown()).optional() });
const noteActions = z.object({ version: z.string().regex(/^[a-f0-9]{64}$/), actions: z.array(z.object({ text: z.string(), line: z.number().int().positive().optional() })) });
const ids = z.object({ ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)).max(5) });

export function reviewAdapters(bb: BbPluginApi, signal: AbortSignal, consent: () => Promise<{ enabled: boolean; signal: AbortSignal }>,
  referenceScope: () => Promise<{ vaultId: string; referenceFolder?: string }> = async () => ({ vaultId: '' })) {
  const diagnose = (stage: string, category: string) => bb.log.warn('Inbox Zero ' + stage + ' ' + category);
  const call = <T extends z.ZodType>(pluginId: string, method: string, input: Parameters<typeof bb.sdk.plugins.callRpc>[0]['input'], outputSchema: T) =>
    bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) })
      .then(value => outputSchema.parse(value));
  const mail = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('fastmail', method, input, output);
  const gtd = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('gtd', method, input, output);
  async function targets() {
    const result: Array<z.infer<typeof destination> & { title: string; status?: 'active' | 'someday'; areaIds?: string[] }> = [];
    let complete = true;
    for (const kind of ['project', 'area'] as const) {
      let cursor: string | undefined;
      for (let pageNumber = 0; pageNumber < 8; pageNumber++) {
        try {
          const params = { limit: 100, ...(kind === 'project' ? { status: 'all' } : {}), ...(cursor ? { cursor } : {}) };
          const page = kind === 'project' ? await gtd('listProjects', params, projectPage) : await gtd('listAreas', params, areaPage);
          const rows = 'projects' in page ? page.projects : page.areas;
          for (const row of rows) {
            if (row.status === 'deferred' || row.status === 'done') continue;
            result.push({ kind, id: row.id, title: row.title, source: page.source.id, ...(row.status ? { status: row.status } : {}),
              ...(kind === 'project' ? { areaIds: row.areaIds ?? (row.areaId ? [row.areaId] : []) } : {}) });
          }
          if (page.coverage !== 'complete') complete = false;
          cursor = page.nextCursor ?? undefined;
          if (!cursor) break;
        } catch {
          diagnose('review_gtd_inventory', 'unavailable');
          complete = false;
          break;
        }
      }
      if (cursor) complete = false;
    }
    return { targets: result, targetsComplete: complete };
  }
  const name = (value: string) => value.normalize('NFKC').replace(/^\p{Extended_Pictographic}\uFE0F?\s+/u, '').trim().toLowerCase();
  type Target = Awaited<ReturnType<typeof targets>>['targets'][number];
  function targetSuggestion(target: Target, basis: z.infer<typeof suggestedTarget>['basis'], inventory: Target[]) {
    const { kind, id, source, title } = target;
    const areas = (target.areaIds ?? []).flatMap(id => {
      const area = inventory.find(row => row.kind === 'area' && row.source === source && row.id === id);
      return area ? [area.title] : [];
    });
    return suggestedTarget.parse({ kind, id, source, title, basis, ...(areas.length ? { areas } : {}) });
  }
  const noteHash = z.string().regex(/^[a-f0-9]{64}$/);
  async function matchingReference(hint: NonNullable<NonNullable<Parameters<NonNullable<ReviewPorts['suggestCalendar']>>[1]['hints']>['reference']>) {
    const prefs = await referenceScope();
    if (!prefs.vaultId || prefs.vaultId === '__none__' || !prefs.referenceFolder) return undefined;
    const { vaultId, root } = vaultScope(prefs.vaultId);
    const referenceFolder = providerPath(root, prefs.referenceFolder);
    const catalog = await call('obsidian', 'vaultInventory', { vaultId, root, folders: [referenceFolder], fields: [] },
      z.object({ source: z.object({ vaultId: z.string() }), notes: z.array(z.object({ path: z.string(), malformed: z.boolean() })), incomplete: z.boolean() }));
    if (catalog.incomplete || catalog.source.vaultId !== vaultId) return undefined;
    const matches = catalog.notes.filter(row => !row.malformed && row.path.startsWith(referenceFolder + '/') && name(posix.basename(row.path, '.md')) === name(hint.title));
    if (matches.length !== 1) return undefined;
    const target = { vaultId, path: matches[0].path, heading: hint.heading };
    const section = await call('obsidian', 'readNoteSection', target, z.object({ hash: noteHash, text: z.string().max(100000) }));
    if (hint.previous && section.text.split(hint.previous).length !== 2) return undefined;
    return { ...target, vaultId: prefs.vaultId, text: hint.text, ...(hint.previous ? { oldText: hint.previous } : {}) };
  }
  function captureText({ action, links, correction }: Parameters<ReviewPorts['capture']>[0]) {
    const escaped = action.replace(/[\\`*_{}\[\]<>!~|]/g, '\\$&');
    const contexts = correction?.previous.match(/(?:[ \t]+\[\[Contexts\/[^\[\]\r\n]+\]\])+$/u)?.[0] ?? '';
    return [escaped, ...links.map((url, index) => '[Email ' + (index + 1) + '](' + url + ')')].join(' ') + contexts;
  }
  async function captureEvidence(effect: Parameters<ReviewPorts['capture']>[0], operationId: string) {
    const { target } = effect;
    let receipt: z.infer<typeof receiptEvidence>;
    try {
      receipt = await call('obsidian', 'noteEvidence', { vaultId: target.source, path: target.id, operationId }, receiptEvidence);
    } catch (error) {
      if (!effect.project) throw error;
      const folder = posix.dirname(target.id);
      const current = await call('obsidian', 'vaultInventory', { vaultId: target.source, root: '', folders: [folder], fields: [] },
        z.object({ source: z.object({ vaultId: z.string() }), notes: z.array(z.object({ path: z.string() })), folders: z.array(z.string()), incomplete: z.boolean() }));
      if (current.incomplete || current.source.vaultId !== target.source || !current.folders.includes(folder) || current.notes.some(row => row.path === target.id)) throw error;
      // An exact absent path lets the user close the attempt. It does not prove a previous write did not happen.
      return { receipt: null, noteVersion: createHash('sha256').update(JSON.stringify([target, 'absent'])).digest('hex'), actionPresent: false };
    }
    const section = await gtd('readNoteActions', target, noteActions);
    if (section.version !== receipt.hash) throw new Error('The GTD note changed during read-back.');
    const expected = captureText(effect);
    const matches = !effect.project || receipt.properties?.area === effect.project.areaId ? section.actions.filter(item => item.text === expected) : [];
    const matched = matches.length === 1 ? matches[0] : undefined;
    return { receipt: receipt.receipt, noteVersion: receipt.hash, actionPresent: matches.length > 0,
      ...(matched?.line ? { currentAction: { line: matched.line, text: matched.text } } : {}) };
  }
  const ports: ReviewPorts = {
    commandReview: true,
    diagnose,
    inspectSubscription: ref => inspectSubscription(bb, ref, signal),
    mailFolders: () => mail('inboxZeroFolders', null, folders),
    async queue(scope, offset) { return (await mail('inboxZeroQueue', { ...scope, offset }, ids)).ids; },
    async validateFolder(accountId, mailboxId) {
      const catalog = await mail('inboxZeroFolders', null, folders);
      return catalog.accountId === accountId && catalog.folders.some(folder => folder.id === mailboxId);
    },
    related: (accountId, emailId, query) => mail('inboxZeroRelated', { accountId, emailId, query }, relatedMatches),
    async suggestTarget(item, mailSources) {
      const hint = item.hints;
      if (!hint || ['news', 'quick_done', 'calendar_reference', 'new_project'].includes(hint.kind ?? '')) return undefined;
      const { targets: inventory, targetsComplete } = await targets();
      const cited = mailSources.filter(row => item.sourceIds.includes(row.id));
      const mentions = (title: string) => cited.some(row => name(row.subject + ' ' + row.text).includes(name(title)));
      const named = (kind: Target['kind'], title?: string) => title && mentions(title) ? inventory.filter(row =>
        row.kind === kind && name(row.title) === name(title) && (hint.kind === 'someday' ? row.status === 'someday' : row.status !== 'someday')) : [];
      const projects = named('project', hint.projectTitle);
      const areas = named('area', hint.areaTitle);
      const result = (matches: Target[], basis: z.infer<typeof suggestedTarget>['basis'], incomplete = !targetsComplete) =>
        ({ matches: matches.slice(0, 8).map(row => targetSuggestion(row, basis, inventory)), incomplete: incomplete || matches.length > 8 });
      let incomplete = !targetsComplete;
      if (hint.kind === 'existing_project' || hint.kind === 'one_off') {
        const pool = projects.length ? projects : inventory.filter(row => row.kind === 'project' && row.status !== 'someday');
        const urls = new Set(cited.map(row => row.url));
        const section = z.object({ links: z.array(z.object({ url: z.string() })), incomplete: z.boolean() });
        const correspondences: Target[] = [];
        // Only an exhaustive check of the relevant pool can establish a unique correspondence.
        for (const target of pool.slice(0, 16)) {
          try {
            const groups = await gtd('readCorrespondence', { source: target.source, id: target.id },
              z.object({ active: section, archived: section, snoozed: section }));
            const parts = [groups.active, groups.archived, groups.snoozed];
            if (parts.some(group => group.links.some(link => urls.has(link.url)))) correspondences.push(target);
            if (parts.some(group => group.incomplete)) incomplete = true;
          } catch { diagnose('review_gtd_correspondence', 'unavailable'); incomplete = true; }
        }
        if (correspondences.length) return result(correspondences, 'correspondence', incomplete || pool.length > 16);
        // Named destinations can still be offered with the observed evidence.
        incomplete ||= pool.length > 16 && !projects.length && !areas.length;
      }
      if (hint.kind === 'someday') return result(projects, 'someday', incomplete);
      if (hint.kind === 'agenda') return result(projects.length ? projects : areas, 'agenda', incomplete);
      if (projects.length) return result(projects, 'named_project', incomplete);
      return result(areas, 'named_area', incomplete);
    },
    async suggestCalendar(accountId, item, anchor) {
      const calendar = item.hints?.calendar;
      if (!calendar && !item.hints?.reference) return undefined;
      const day = calendar?.originalDate ?? calendar?.proposedStart.slice(0, 10) ?? anchor.receivedAt.slice(0, 10);
      const from = addDays(day, -7), to = addDays(day, 7);
      const window = { after: new Date(vancouverMidnight(from)).toISOString(), before: new Date(vancouverMidnight(addDays(to, 1))).toISOString() };
      const [found, reference] = await Promise.allSettled([
        calendar ? mail('inboxZeroCalendarFind', { accountId, emailId: anchor.id, query: calendar.title, window },
          z.object({ invitationUrl: z.string(), events: z.array(calendarEvent).max(25), incomplete: z.boolean() })) : undefined,
        item.hints?.reference ? matchingReference(item.hints.reference) : undefined,
      ]);
      if (found.status === 'rejected') diagnose('review_calendar_suggestion', 'unavailable');
      if (reference.status === 'rejected') diagnose('review_reference_suggestion', 'unavailable');
      const verified = found.status === 'fulfilled' && found.value?.invitationUrl === anchor.url ? found.value : undefined;
      const events = (calendar ? verified?.events.filter(row => name(row.title) === name(calendar.title) &&
        (!calendar.originalDate || row.start.startsWith(calendar.originalDate))) : undefined) ?? [];
      return calendarSuggestion.parse({ emailId: anchor.id, from, to, events, incomplete: Boolean(calendar && (!verified || verified.incomplete)),
        ...(reference.status === 'fulfilled' && reference.value ? { note: reference.value } : {}) });
    },
    readOriginal:(accountId, emailId) => mail('inboxZeroOriginal', { accountId, emailId }, source.extend({ original, sender: z.email().optional() })),
    readSource: (accountId, emailId) => mail('inboxZeroSourceState', { accountId, emailId }, source),
    async projectDestination(area, title) {
      const { source: inventory } = await gtd('listProjects', { limit: 1, status: 'active' },
        z.object({ source: z.object({ id: z.string(), scope: z.string(), obsidian: z.object({ root: z.string() }) }) }));
      if (area.kind !== 'area' || inventory.id !== area.source) throw new Error('Choose an Area in the configured project vault.');
      return destination.parse({ kind: 'project', source: inventory.id, id: posix.join(inventory.obsidian.root, inventory.scope, title + '.md') });
    },
    evidence: (accountId, emailId) => mail('inboxZeroEvidence', { accountId, emailId }, evidence),
    async investigate(input, request) {
      const settings = await consent();
      if (!settings.enabled) return null;
      try { return await analyzeWithClaude(input, AbortSignal.any([signal, request, settings.signal])); }
      catch (error) {
        diagnose('review_claude', error instanceof ScoutError ? error.category : 'unavailable');
        return null;
      }
    },
    async thread(requestId, spawn) {
      const projects = await bb.sdk.projects.list({ includePersonal: true, signal });
      const personal = projects.find(project => project.kind === 'personal');
      if (!personal) throw new Error('Personal project is unavailable');
      if (spawn) {
        const thread = await bb.sdk.threads.spawn({
          projectId: personal.id, environment: { type: 'project-default' }, visibility: 'hidden',
          title: 'Discuss an Inbox Zero email', pluginMetadata: { inboxZeroDiscussion: requestId },
          prompt: 'The user opened an Inbox Zero discussion thread. Wait for the user to supply context or ask a question. If the user asks about this email, use inbox_zero_discussion_context for the exact original links and verified review context. This opening grants no permission to read additional email or change records.',
        });
        return thread.id;
      }
      let matched: string | undefined;
      for (const archived of [false, true]) {
        for (let offset = 0; offset < 5000; offset += 100) {
          const page = await bb.sdk.threads.list({ projectId: personal.id, includeHidden: true, archived, limit: 100, offset, signal });
          if (!page.length) break;
          const metadata = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map(thread => thread.id), signal });
          for (const entry of metadata.threads) if (entry.metadata.inboxZeroDiscussion === requestId) {
            if (matched && matched !== entry.threadId) return undefined;
            matched = entry.threadId;
          }
          if (page.length < 100) break;
          if (offset === 4900) return undefined;
        }
      }
      return matched;
    },
    async capture(effect, operationId, reconcile): Promise<CaptureOutcome> {
      const text = captureText(effect);
      if (text.length > 2000) return 'permanent';
      if (!reconcile) {
        if (effect.project) {
          const result = await gtd('inboxZeroCreateProject', { source: effect.target.source, id: effect.project.areaId, name: effect.project.title,
            expectedId: effect.target.id, operationId, action: effect.action, links: effect.links },
          z.object({ state: z.enum(['created', 'exists', 'blocked', 'uncertain']), id: z.string().optional() }));
          if (result.state === 'exists' || result.state === 'blocked') return 'permanent';
          if (result.state === 'uncertain' || result.id !== effect.target.id) return 'uncertain';
        } else {
          if (effect.correction) {
            const current = await gtd('readNoteActions', effect.target, noteActions);
            if (current.version !== effect.correction.version || !current.actions.some(row => row.line === effect.correction!.line && row.text === effect.correction!.previous))
              return 'permanent';
          }
          const change: Record<string, string | number> = effect.correction
            ? { operation: 'edit', text, line: effect.correction.line, version: effect.correction.version } : { operation: 'add', text };
          const result = await gtd('changeNoteAction', { ...effect.target, operationId, change }, captureResult);
          if (result.outcome === 'not_saved') {
            return effect.correction || result.reason === 'invalid_section' || result.reason === 'missing_action' ? 'permanent' : 'retryable';
          }
        }
      }
      const readback = await captureEvidence(effect, operationId);
      if (readback.receipt === 'not_saved' && !readback.actionPresent) return 'retryable';
      if (readback.receipt === 'saved_locally_pending_sync' && readback.actionPresent) return 'confirmed';
      if (readback.receipt === 'saved_locally_pending_sync') diagnose('review_gtd_capture', 'readback_unconfirmed');
      return 'uncertain';
    },
    captureEvidence,
    archive: (plan, operationId, reconcile) => mail('inboxZeroArchive', { ...plan, operationId, reconcile }, archiveOutcome),
    standing: input => {
      const { emailId, paths } = standing.parse(input);
      return mail('inboxZeroStandingSource', { emailId, paths }, source.extend({ expectedMailboxIds: z.array(z.string()).max(25) }));
    },
  };
  return {
    ports, targets,
    async corrections(target: z.infer<typeof destination>) {
      return gtd('readNoteActions', target, correctionOptions);
    },
    async setup() {
      const [catalog, destinations] = await Promise.all([
        mail('inboxZeroFolders', null, folders).catch(() => { diagnose('review_fastmail_folders', 'unavailable'); return undefined; }),
        targets(),
      ]);
      return { available: Boolean(catalog), ...(catalog ? { catalog } : {}),
        targets: destinations.targets.map(({ areaIds: _areaIds, ...target }) => target),
        targetsComplete: destinations.targetsComplete,
      };
    },
  };
}
