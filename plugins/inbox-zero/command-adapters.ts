import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { commandDigest, type Card, type CommandPorts, type Details, type Resolution, type ScopeEvidence, type WritePlan } from './commands.ts';
import type { ProviderCommand } from './command-contract.ts';
import { archiveOutcome, destination, source } from './review-contract.ts';
import { providerPath, vaultScope } from './vaults.ts';
import { addDays, vancouverMidnight } from './vancouver.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const field = z.string();
const projectStatus = z.enum(['active', 'deferred', 'someday', 'done']);
const state = z.object({ state: z.string(), planId: z.uuid().optional(), destination: field.optional(),
  linkedThreads: z.number().optional(), reviewProof: hash.optional() });
const note = z.object({ hash, receipt: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']).nullable(),
  receiptHash: hash.optional(), receiptPreviousHash: hash.nullable().optional() });
const saved = z.object({ outcome: z.enum(['saved_locally_pending_sync', 'unchanged', 'not_saved', 'uncertain']), reason: field.optional() });
const actions = z.object({ version: hash, actions: z.array(z.object({ line: z.number(), text: field, status: z.enum(['todo', 'in_progress', 'done']) })) });
const section = z.object({ hash, text: field.max(16000) });
const links = z.object({ links: z.array(z.object({ url: field })), incomplete: z.boolean() });
const correspondence = z.object({ hash, correspondence: z.object({ active: links, archived: links, snoozed: links }) });
const folders = z.object({ source: z.object({ vaultId: field }), incomplete: z.boolean(),
  folders: z.array(field), notes: z.array(z.object({ path: field, malformed: z.boolean() })) });
const entry = z.object({ id: field, title: field, status: projectStatus.optional() });
const binding = z.object({ id: field, scope: field, obsidian: z.object({ root: field }) });
const catalog = z.object({ source: binding, coverage: field, projects: z.array(entry), nextCursor: field.nullable().optional() });
const areas = z.object({ source: z.object({ id: field }), coverage: field, areas: z.array(entry), nextCursor: field.nullable().optional() });
const routeGroup = z.object({ uid: field, name: field });
const routeState = z.object({ email: z.email(), contact: z.object({ uid: field, name: field, emails: z.array(z.email()) }).nullable(),
  groups: z.array(routeGroup), candidates: z.array(routeGroup), available: z.boolean(), proof: hash });
const providerWrite = z.object({ state: z.enum(['confirmed', 'changed', 'failed', 'uncertain']), eventId: field.optional() });
const participants = z.array(z.object({ email: z.email(), name: field.optional() }));
const event = z.object({ eventId: field, title: field, start: field, timeZone: field, duration: field, calendarId: field,
  calendarName: field, attendeeCount: z.number().nullable(), participants: participants.nullable().optional() });
const calendarState = z.object({ events: z.array(event), incomplete: z.boolean(), calendars: z.array(z.object({ id: field, name: field })),
  createAvailable: z.boolean(), updateAvailable: z.boolean() });
const eventQuery = z.object({ accountId: field, emailId: field, query: field, windows: z.array(z.object({ after: field, before: field })) });
const archiveState = source.extend({ before: z.array(field), after: z.array(field), removed: field });
const inventoryTarget = destination.extend({ title: field, status: projectStatus.optional() });
type InventoryTarget = z.infer<typeof inventoryTarget>;

const normalize = (value: string) => value.normalize('NFKC').replace(/^\p{Extended_Pictographic}\uFE0F?\s+/u, '').trim().toLowerCase();
const escaped = (text: string) => text.replace(/[\\`*_{}\[\]<>!~|]/g, '\\$&');
const refTarget = ({ kind, source, id }: InventoryTarget) => ({ kind, source, id });
const named = ({ title }: InventoryTarget, value?: string) => value !== undefined && normalize(title) === normalize(value);
const mark = (status: string) => ({ active: 'Active', someday: 'Someday/Maybe', deferred: 'Deferred', done: 'Done',
  todo: 'To do', in_progress: 'In progress' })[status] ?? status;
const routeKey = (url: string) => url.replace(/\.[A-Za-z0-9_-]+\?u=/, '?u=');
const localTime = (value: string) => value.length === 16 ? value + ':00' : value.replace(/\.0+$/, '');
const addresses = (value?: z.infer<typeof participants> | null) => value?.map(row => row.email.toLowerCase()).sort();
const windowAround = (day: string) => ({
  after: new Date(vancouverMidnight(addDays(day, -1))).toISOString(),
  before: new Date(vancouverMidnight(addDays(day, 2))).toISOString(),
});
const matchedSave = (input: z.infer<typeof note>, expected?: string) => input.receipt === 'saved_locally_pending_sync' &&
  input.receiptHash === input.hash && (expected === undefined || input.receiptPreviousHash === expected);

export function commandAdapters(bb: BbPluginApi, lifetime: AbortSignal,
  referenceScope: () => Promise<{ vaultId: string; referenceFolder?: string }>): CommandPorts {
  const call = <T extends z.ZodType>(pluginId: string, method: string,
    input: Parameters<typeof bb.sdk.plugins.callRpc>[0]['input'], outputSchema: T) =>
    bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal: AbortSignal.any([lifetime, AbortSignal.timeout(40000)]) })
      .then(value => outputSchema.parse(value));
  const mail = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('fastmail', method, input, output);
  const gtd = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('gtd', method, input, output);
  const obsidian = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('obsidian', method, input, output);
  const readNote = (source: string, id: string, operationId?: string) =>
    obsidian('noteEvidence', { vaultId: source, path: id, ...(operationId ? { operationId, includeReceiptHash: true } : {}) }, note);
  const readRoute = (scope: { accountId: string; emailId: string }) =>
    mail('inboxZeroRouteState', { accountId: scope.accountId, emailId: scope.emailId }, routeState);
  const readCalendar = (input: z.infer<typeof eventQuery>) => mail('inboxZeroEventState', input, calendarState);
  let inventoryPromise: ReturnType<typeof inventory> | undefined;
  function sharedInventory() {
    if (!inventoryPromise) inventoryPromise = inventory().finally(() => { inventoryPromise = undefined; });
    return inventoryPromise;
  }
  async function inventory() {
    let config: z.infer<typeof binding> | undefined;
    const targets: InventoryTarget[] = [];
    for (const kind of ['project', 'area'] as const) {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const args = { limit: 100, ...(cursor ? { cursor } : {}) };
        const result = kind === 'project' ? await gtd('listProjects', { ...args, status: 'all' }, catalog) :
          await gtd('listAreas', args, areas);
        if (result.coverage !== 'complete') throw new Error('GTD inventory is incomplete.');
        if ('projects' in result) config = result.source;
        for (const row of 'projects' in result ? result.projects : result.areas) targets.push({ ...row, source: result.source.id, kind });
        cursor = result.nextCursor ?? undefined;
        if (!cursor) break;
      }
      if (cursor) throw new Error('GTD inventory is incomplete.');
    }
    return { config: binding.parse(config), targets };
  }
  const noteResource = (source: string, id: string) => JSON.stringify(['note', source, id]);

  return {
    async routing(scope) {
      const found = await readRoute(scope);
      if (found.groups.some(group => ['Paperwork', 'Feed'].includes(group.name))) return [];
      const sourceIds = [scope.emailId];
      const results: ProviderCommand[] = found.candidates.map(group => ({
        kind: 'route_sender', group: z.enum(['Paperwork', 'Feed']).parse(group.name), sourceIds,
        ...(!found.contact ? { createName: found.email } : {}),
      }));
      if (!found.contact && found.available) results.unshift({ kind: 'create_contact', sourceIds, name: found.email });
      return results;
    },
    async resolve(scope, draft, choice) {
      const details = (title: string, fields: Details['fields'] = []): Details => ({
        title, fields: [{ label: 'Fastmail account', after: scope.accountId }, ...fields], originals: scope.originals,
      });
      const ready = (label: string, fields: Details['fields'], plan: Omit<WritePlan, 'kind'>): Resolution =>
        ({ card: { details: details(label, fields), state: 'ready' }, plan: { ...plan, kind: draft.kind } });
      const blocked = (title: string, reason: string, state: Card['state'] = 'unavailable'): Resolution =>
        ({ card: { details: details(title), state, reason } });
      const ask = (title: string, reason: string, inputs: Card['inputs'], options?: Card['options']): Resolution =>
        ({ card: { details: details(title), state: 'needs_input', reason, inputs, options } });

      if (draft.kind === 'archive') {
        const { accountId, mailboxId } = scope;
        const emailId = draft.sourceIds[0];
        const { before, after, removed, ...facts } = await mail('inboxZeroArchivePreview', { accountId, emailId, mailboxId }, archiveState);
        const archive = { ...facts, expectedMailboxIds: [mailboxId], filing: 'review' as const };
        return ready('Archive ' + scope.originals[0].subject, [{ label: 'Remove from', before: removed },
          { label: 'Fastmail folders', before: before.join(', '), after: after.join(', ') }], { input: {}, archive, resource: 'mail:' + accountId + ':' + emailId });
      }

      if (draft.kind === 'route_sender' || draft.kind === 'create_contact') {
        const { accountId, emailId } = scope;
        const found = await readRoute(scope);
        const group = draft.kind === 'route_sender' ? draft.group : undefined;
        const title = group ? 'Route future mail to ' + group : 'Create contact';
        const selected = found.candidates.find(row => row.name === group);
        if (group && !selected) return blocked(title, 'Fastmail did not verify one exact ' + group + ' contact group.');
        if (found.groups.some(row => ['Paperwork', 'Feed'].includes(row.name)) || !group && found.contact)
          return blocked(title, 'Fastmail already has this contact or routing.', 'already_applied');
        if (!found.contact && !found.available) return blocked(title, 'Fastmail contact creation is unavailable.');
        const name = found.contact?.name ?? choice?.name;
        if (!name) return ask(title, 'Enter a name for ' + found.email + '.', ['name']);
        const groupNames = found.groups.map(row => row.name);
        return ready(title, [
          { label: 'Contact', before: found.contact?.name ?? 'No contact', after: name },
          { label: 'Addresses affected', after: (found.contact?.emails ?? [found.email]).join(', ') },
          ...(group ? [{ label: 'Groups for future mail', before: groupNames.join(', ') || 'None', after: [...groupNames, group].join(', ') }] : []),
        ], { input: { accountId, emailId, ...(group ? { group } : {}), ...(!found.contact ? { name } : {}),
          expected: found.proof, email: found.email, uid: found.contact?.uid, groups: found.groups.map(row => row.uid),
          addresses: found.contact?.emails ?? [found.email], groupUid: selected?.uid },
          resource: 'contact:' + accountId + ':' + found.email.toLowerCase() });
      }

      if (draft.kind === 'create_event' || draft.kind === 'update_event') {
        const creating = draft.kind === 'create_event';
        const title = (creating ? 'Create event · ' : 'Update event · ') + draft.title;
        const start = choice?.start ?? draft.start;
        if (!start || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(start) ||
            !z.iso.datetime({ local: true }).safeParse(localTime(start)).success)
          return ask(title, 'Enter the local event date and time.', ['start']);
        const normalizedStart = localTime(start);
        const day = normalizedStart.slice(0, 10);
        const days = [...new Set([...(creating ? [] : [draft.originalDate ?? day]), day])];
        const input = { accountId: scope.accountId, emailId: scope.originals[0].id, query: draft.title, windows: days.map(windowAround) };
        const current = await readCalendar(input);
        if (current.incomplete) return blocked(title, 'Fastmail returned incomplete calendar evidence.');
        if (creating && !current.createAvailable || !creating && !current.updateAvailable)
          return blocked(title, 'The connected Fastmail account did not grant the required calendar operation.');
        const matches = current.events.filter(row => normalize(row.title) === normalize(draft.title) &&
          (creating || !draft.originalDate || row.start.startsWith(draft.originalDate)) &&
          (!choice?.eventId || row.eventId === choice.eventId) && (!choice?.calendarId || row.calendarId === choice.calendarId) &&
          (!draft.calendar || choice?.calendarId || normalize(draft.calendar) === normalize(row.calendarName)));
        if (!creating && matches.length !== 1) {
          const options = current.events.filter(row => normalize(row.title) === normalize(draft.title)).map(row =>
            ({ id: row.eventId, calendarId: row.calendarId, name: row.calendarName + ' · ' + row.start + ' ' + row.timeZone }));
          return options.length ? ask(title, 'Choose the exact event to update.', ['eventId'], { events: options }) :
            blocked(title, 'Fastmail could not verify an exact event in the date range.');
        }
        const previous = creating ? undefined : matches[0];
        const calendars = current.calendars.filter(row => choice?.calendarId ? row.id === choice.calendarId :
          draft.calendar ? normalize(row.name) === normalize(draft.calendar) : true);
        const calendar = previous ? current.calendars.find(row => row.id === previous.calendarId) : calendars.length === 1 ? calendars[0] : undefined;
        if (!calendar) return ask(title, 'Choose the exact Fastmail calendar.', ['calendarId'], { calendars: current.calendars });
        const timeZone = previous?.timeZone ?? choice?.timeZone ?? draft.timeZone;
        try { if (!timeZone) throw new Error(); new Intl.DateTimeFormat('en', { timeZone }); }
        catch { return ask(title, 'Enter the event time zone, such as America/Vancouver.', ['timeZone']); }
        if (previous && draft.timeZone && draft.timeZone !== previous.timeZone)
          return blocked(title, 'The proposed time zone differs from the exact event. Review its local time in Fastmail.');
        const duration = previous?.duration ?? choice?.duration ?? (creating ? draft.duration : undefined);
        if (!duration || !/^PT(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?$/.test(duration) || !/[1-9]/.test(duration))
          return ask(title, 'Enter the event duration.', ['duration']);
        const recipients = previous?.participants ?? (creating ? draft.participants : undefined) ?? [];
        if (previous && (!previous.participants && previous.attendeeCount !== 0))
          return blocked(title, 'Fastmail could not verify the recipients of the event update.');
        if (new Set(addresses(recipients)).size !== recipients.length) return blocked(title, 'Check the duplicate invitee addresses.');
        if (previous ? localTime(previous.start) === normalizedStart :
            matches.some(row => row.calendarId === calendar.id && localTime(row.start) === normalizedStart && row.timeZone === timeZone))
          return blocked(title, 'The event already has this start time.', 'already_applied');
        return ready(title, [
          { label: 'Calendar', after: calendar.name + ' · ' + calendar.id },
          { label: 'Start', before: previous ? previous.start + ' ' + previous.timeZone : undefined, after: normalizedStart + ' ' + timeZone },
          { label: 'Duration', after: duration },
          { label: previous ? 'Update recipients' : 'Invitees', after: recipients.map(row => row.name ? row.name + ' <' + row.email + '>' : row.email).join(', ') || 'None' },
        ], { input: { ...input, expected: commandDigest(current), calendarId: calendar.id, eventId: previous?.eventId,
          title: previous?.title ?? draft.title, start: normalizedStart, timeZone: timeZone!, duration, participants: recipients },
          resource: JSON.stringify(['calendar', scope.accountId, calendar.id, previous?.eventId ?? [draft.title, normalizedStart]]) });
      }

      if (draft.kind === 'update_reference') {
        const title = 'Update reference · ' + draft.note;
        const configured = await referenceScope();
        if (!configured.referenceFolder || !configured.vaultId) return blocked(title, 'Choose a reference folder in Inbox Zero settings.');
        const { root, vaultId } = vaultScope(configured.vaultId);
        const folder = providerPath(root, configured.referenceFolder);
        const search = await obsidian('vaultInventory', { vaultId, root, folders: [folder], fields: [] }, folders);
        const scoped = search.notes.filter(row => row.path.startsWith(folder + '/') && !row.malformed);
        const matches = scoped.filter(row => choice?.notePath ? row.path === choice.notePath :
          row.path === draft.note || normalize(posix.basename(row.path, '.md')) === normalize(draft.note));
        if (search.incomplete || search.source.vaultId !== vaultId)
          return blocked(title, 'Obsidian could not verify the configured reference folder.');
        if (matches.length !== 1) return ask(title, 'Choose an exact reference note in the configured folder.', ['notePath'],
          { notes: (matches.length ? matches : scoped).slice(0, 100).map(row => row.path) });
        const input = { vaultId, path: matches[0].path, heading: draft.heading };
        const prior = await obsidian('readNoteSection', input, section);
        const text = draft.text + ' ' + scope.originals.map((mail, index) => '[Email ' + (index + 1) + '](' + mail.url + ')').join(' ');
        if (prior.text.includes(draft.text)) return blocked(title, 'This reference already contains the proposed wording.', 'already_applied');
        if (draft.previous && prior.text.split(draft.previous).length !== 2)
          return blocked(title, 'The previous wording does not appear exactly once in the section.');
        const next = draft.previous ? prior.text.replace(draft.previous, () => text) :
          prior.text + (prior.text && !prior.text.endsWith('\n') ? '\n' : '') + text + '\n';
        if (next.length > 16000) return blocked(title, 'The reference section exceeds the supported size.');
        return ready(title, [{ label: 'Note and section', after: input.path + ' · ' + input.heading },
          { label: 'Reference text', before: draft.previous ?? 'New entry', after: draft.text }],
        { input: { ...input, text: next }, expectedHash: prior.hash, resource: noteResource(vaultId, input.path) });
      }

      const { config, targets } = await sharedInventory();
      const action = draft.kind === 'add_action' || draft.kind === 'edit_action';
      const wanted = action ? draft.target : draft.kind === 'create_project' ? { kind: 'area', title: draft.area } :
        { kind: 'project', title: draft.project };
      const pool = targets.filter(row => (!wanted?.kind || row.kind === wanted.kind) &&
        (draft.kind !== 'add_action' || row.status !== 'done'));
      const candidates = pool.filter(row => choice?.target ? row.id === choice.target.id && row.source === choice.target.source &&
        row.kind === choice.target.kind : named(row, wanted?.title));
      const title = draft.kind === 'add_action' ? 'Create action · ' + draft.text :
        draft.kind === 'edit_action' ? 'Update action · ' + draft.previous :
        draft.kind === 'create_project' ? 'Create project · ' + draft.title :
        (draft.kind === 'project_status' ? 'Change project status · ' : 'Attach conversation · ') + draft.project;
      if (candidates.length !== 1)
        return ask(title, 'Choose the exact GTD destination.', ['target'], { targets: (candidates.length ? candidates : pool).slice(0, 100) });
      const target = refTarget(candidates[0]);
      const visible = { label: 'GTD destination', after: candidates[0].title + ' · ' + target.id };
      const { source, id } = target;
      const resource = noteResource(source, id);
      const actionLinks = [...new Map(scope.originals.map(mail => [routeKey(mail.url), mail.url])).values()];
      const withLinks = (text: string) => [escaped(text), ...actionLinks.map((url, index) => '[Email ' + (index + 1) + '](' + url + ')')].join(' ');

      if (draft.kind === 'add_action' || draft.kind === 'edit_action') {
        const prior = await gtd('readNoteActions', target, actions);
        if (draft.kind === 'add_action') {
          const text = withLinks(draft.text);
          if (prior.actions.some(row => normalize(row.text.split(/ \[Email \d+\]\(/)[0]) === normalize(escaped(draft.text))))
            return blocked(title, 'The destination already has an action with this wording.', 'already_applied');
          if (text.length > 1900) return blocked(title, 'Choose an action with fewer linked conversations.');
          let contexts: string[] | undefined;
          if (draft.context) {
            const available = await gtd('listContexts', null, z.object({ source: field, complete: z.boolean(), names: z.array(field) }));
            if (!available.complete || available.source !== source) return blocked(title, 'The exact GTD context list is incomplete.');
            const matching = available.names.filter(name => choice?.context ? name === choice.context :
              draft.context === 'decide' ? normalize(name) === 'decide' : draft.person && /\bagenda\b/i.test(name) &&
                normalize(name).includes(normalize(draft.person)));
            if (matching.length !== 1) return ask(title, 'Choose the exact GTD context.', ['context'],
              { contexts: matching.length ? matching : available.names });
            contexts = matching;
          }
          return ready(title, [visible, { label: 'Action', after: draft.text }, ...(contexts ? [{ label: 'Context', after: contexts.join(', ') }] : [])],
            { input: { ...target, change: { operation: 'add', text, contexts } }, expectedHash: prior.version, resource });
        }
        const matching = prior.actions.filter(row => choice?.line ? row.line === choice.line :
          normalize(row.text.split(/ \[Email \d+\]\(/)[0].replace(/ \[\[Contexts\/.*$/, '')) === normalize(draft.previous));
        if (matching.length !== 1) return ask(title, 'Choose the exact existing action.', ['line'],
          { actions: (matching.length ? matching : prior.actions).slice(0, 100) });
        const row = matching[0];
        if (!draft.text && !draft.status || (!draft.text || normalize(row.text) === normalize(draft.text)) && (!draft.status || draft.status === row.status))
          return blocked(title, 'The action already has the requested state.', 'already_applied');
        const text = draft.text ? withLinks(draft.text) : undefined;
        if (text && text.length > 1900) return blocked(title, 'Choose an action with fewer linked conversations.');
        return ready(title, [visible, { label: 'Action', before: row.text, after: draft.text ?? row.text },
          { label: 'Status', before: mark(row.status), after: mark(draft.status ?? row.status) }],
        { input: { ...target, change: { operation: 'edit', line: row.line, text, status: draft.status } }, expectedHash: prior.version, resource });
      }

      if (draft.kind === 'create_project') {
        if (source !== config.id || !/^[^./\\[\]#|%<>:"]([^/\\[\]#|%<>:"]{0,199})$/.test(draft.title) || !actionLinks.length || actionLinks.length > 5)
          return blocked(title, 'Choose a valid project name, Area and up to five distinct email conversations.');
        if (targets.some(row => row.kind === 'project' && normalize(row.title) === normalize(draft.title)))
          return blocked(title, 'A project with the proposed name already exists.', 'already_applied');
        const projectFolder = providerPath(config.obsidian.root, config.scope);
        const search = await obsidian('vaultInventory', { vaultId: source, root: config.obsidian.root, folders: [projectFolder], fields: [] }, folders);
        const directories = draft.status === 'active' ? [projectFolder] : search.folders.filter(row =>
          posix.dirname(row) === projectFolder && posix.basename(row).toLowerCase() === 'someday');
        const [directory] = directories;
        if (search.incomplete || search.source.vaultId !== source || directories.length !== 1 || !search.folders.includes(directory))
          return blocked(title, 'Check the configured Projects or Someday folder in Obsidian.');
        const expectedId = posix.join(directory, draft.title + '.md');
        if (search.folders.includes(expectedId) || search.notes.some(row => row.path === expectedId)) return blocked(title, 'The destination already exists.');
        return ready(title, [{ label: 'Project', after: expectedId }, { label: 'Status', after: mark(draft.status) },
          { label: 'Area', after: visible.after }, ...(draft.action ? [{ label: 'Initial action', after: draft.action }] : [])],
        { input: { source, id, expectedId, name: draft.title, status: draft.status, action: draft.action, links: actionLinks },
          resource: noteResource(source, expectedId) });
      }
      if (draft.kind === 'project_status') {
        const previous = candidates[0].status;
        if (!previous) return blocked(title, 'GTD did not verify the prior project status.');
        if (previous === draft.status) return blocked(title, 'The project already has this status.', 'already_applied');
        const prior = await readNote(source, id);
        const next = await gtd('inboxZeroPreviewStatus', { source, id, status: draft.status, expectedHash: prior.hash }, state);
        if (!next.destination || !next.reviewProof || next.state !== 'prepared') return blocked(title, 'GTD could not verify the destination and links for this move.');
        return ready(title, [{ label: 'Project path', before: id, after: next.destination },
          { label: 'Status', before: mark(previous), after: mark(draft.status) },
          { label: 'Linked BB conversations', after: String(next.linkedThreads ?? 0) }],
        { input: { source, id, status: draft.status, destination: next.destination, reviewProof: next.reviewProof },
          expectedHash: prior.hash, resource });
      }

      const before = await gtd('inboxZeroReadCorrespondence', { source, id }, correspondence);
      if (Object.values(before.correspondence).some(section => section.incomplete)) return blocked(title, 'GTD correspondence is incomplete.');
      if (actionLinks.length !== 1) return blocked(title, 'Choose a proposal for one exact Fastmail conversation.');
      const url = actionLinks[0];
      if (Object.values(before.correspondence).some(section => section.links.some(link => routeKey(link.url) === routeKey(url))))
        return blocked(title, 'This conversation already appears in the project.', 'already_applied');
      return ready(title, [visible, { label: 'Project correspondence', before: 'No saved link', after: 'Active conversations' }],
        { input: { source, id, url, title: scope.originals[0].subject || '(no subject)' }, expectedHash: before.hash, resource });
    },

    async prepare(plan) {
      if (plan.kind !== 'project_status') return true;
      const { source, id, status, destination, reviewProof } = plan.input;
      const result = await gtd('inboxZeroPrepareStatus', { source, id, status, expectedHash: plan.expectedHash } as Parameters<typeof call>[2], state);
      if (result.state !== 'prepared' || result.destination !== destination || result.reviewProof !== reviewProof || !result.planId) return false;
      plan.providerPlanId = result.planId;
      return true;
    },

    async write(plan, operationId) {
      const input = plan.input;
      if (plan.archive) {
        const result = await mail('inboxZeroArchive', { ...plan.archive, reconcile: false, operationId }, archiveOutcome);
        return result === 'confirmed' || result === 'uncertain' || result === 'changed' ? result : result === 'skipped' ? 'changed' : 'failed';
      }
      if (plan.kind === 'route_sender' || plan.kind === 'create_contact') {
        const { accountId, emailId, group, name, expected } = input;
        return (await mail('inboxZeroRouteWrite', { accountId, emailId, group, name, expected } as Parameters<typeof call>[2], providerWrite)).state;
      }
      if (plan.kind === 'create_event' || plan.kind === 'update_event') {
        const result = await mail('inboxZeroEventWrite', input as Parameters<typeof call>[2], providerWrite);
        plan.resultId = result.eventId;
        return result.state;
      }
      if (plan.kind === 'project_status') {
        const result = await gtd('inboxZeroApplyStatus', { planId: plan.providerPlanId! }, state);
        return result.state === 'links_verified' ? 'confirmed' : 'uncertain';
      }
      if (plan.kind === 'create_project') {
        const result = await gtd('inboxZeroCreateProject', { ...input, operationId } as Parameters<typeof call>[2], state.extend({ id: field.optional() }));
        if (result.state === 'exists' || result.state === 'blocked') return 'changed';
        if (result.state !== 'created' || result.id !== input.expectedId) return 'uncertain';
        const saved = await readNote(String(input.source), String(input.expectedId), operationId);
        return matchedSave(saved) ? 'confirmed' : 'uncertain';
      }
      if (plan.kind === 'attach_email') {
        const result = await gtd('addCorrespondence', { ...input, expectedHash: plan.expectedHash, operationId } as Parameters<typeof call>[2],
          z.object({ state: field.optional(), code: field.optional() }));
        if (result.state === 'already_linked' || result.state === 'not_saved') return 'changed';
        if (result.code) return 'failed';
        if (result.state !== 'added') return 'uncertain';
      } else {
        const result = plan.kind === 'update_reference'
          ? await obsidian('writeNoteSection', { ...input, operationId, expectedHash: plan.expectedHash } as Parameters<typeof call>[2], saved)
          : await gtd('changeNoteAction', { ...input, operationId, change: { ...(input.change as Record<string, string>),
              version: plan.expectedHash } } as Parameters<typeof call>[2], saved);
        if (result.outcome === 'not_saved') return result.reason === 'changed' ? 'changed' : 'failed';
        if (result.outcome === 'unchanged') return 'changed';
        if (result.outcome === 'uncertain') return 'uncertain';
      }
      const readback = await readNote(String(input.source ?? input.vaultId), String(input.id ?? input.path), operationId);
      if (!matchedSave(readback, plan.expectedHash)) return 'uncertain';
      plan.resultHash = readback.hash;
      return 'confirmed';
    },

    async check(plan, operationId) {
      const input = plan.input;
      if (plan.archive) {
        const result = await mail('inboxZeroArchive', { ...plan.archive, operationId, reconcile: true }, archiveOutcome);
        const actual = await mail('inboxZeroSourceState', { accountId: plan.archive.accountId, emailId: plan.archive.emailId }, source);
        return { state: result === 'confirmed' ? 'confirmed' : 'uncertain', evidence: actual };
      }
      if (plan.kind === 'route_sender' || plan.kind === 'create_contact') {
        const current = await readRoute({ accountId: String(input.accountId), emailId: String(input.emailId) });
        const appeared = !!current.contact && (input.uid ? current.contact.uid === input.uid : current.contact.name === input.name) &&
          JSON.stringify(current.contact.emails) === JSON.stringify(input.addresses);
        const routed = (!input.groupUid || current.groups.some(row => row.uid === input.groupUid)) &&
          z.array(field).parse(input.groups).every(uid => current.groups.some(row => row.uid === uid));
        return { state: appeared && routed ? 'confirmed' : 'uncertain', evidence: current };
      }
      if (plan.kind === 'create_event' || plan.kind === 'update_event') {
        const current = await readCalendar(eventQuery.parse(input));
        const exactId = input.eventId ?? plan.resultId;
        const desiredRecipients = participants.parse(input.participants);
        const matches = current.events.filter(row => exactId && row.eventId === exactId &&
          row.calendarId === input.calendarId && row.title === input.title && localTime(row.start) === input.start &&
          row.timeZone === input.timeZone && row.duration === input.duration &&
          (plan.kind === 'create_event' && !desiredRecipients.length && row.participants == null ||
            JSON.stringify(addresses(row.participants ?? (row.attendeeCount === 0 ? [] : null))) === JSON.stringify(addresses(desiredRecipients))));
        return { state: !current.incomplete && matches.length === 1 ? 'confirmed' : 'uncertain', evidence: current };
      }
      if (plan.kind === 'project_status') {
        const observed = await gtd('inboxZeroCheckStatus', { planId: plan.providerPlanId! }, state);
        return { state: observed.state === 'links_verified' ? 'confirmed' : 'uncertain', evidence: observed };
      }
      const observed = await readNote(String(input.source ?? input.vaultId), String(input.expectedId ?? input.id ?? input.path), operationId);
      return { state: matchedSave(observed, plan.expectedHash) ? 'confirmed' : observed.receipt === 'not_saved' ? 'failed' : 'uncertain',
        evidence: observed };
    },
  };
}
