import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { analyzeWithClaude, ScoutError } from './claude-scout.ts';
import { archiveOutcome, destination, evidence, folders, original, source, standing } from './review-contract.ts';
import { relatedMatches } from './related-contract.ts';
import type { CaptureOutcome } from './review-state.ts';
import type { ReviewPorts } from './review.ts';

const entries = z.array(z.object({ id: z.string(), title: z.string() }));
const projectPage = z.object({ source: z.object({ id: z.string() }), projects: entries, nextCursor: z.string().nullable().optional(),
  coverage: z.string() });
const areaPage = z.object({ source: z.object({ id: z.string() }), areas: entries, nextCursor: z.string().nullable().optional(),
  coverage: z.string() });
const saveOutcome = z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']);
const captureResult = z.object({ outcome: z.enum([...saveOutcome.options, 'unchanged']),
  reason: z.enum(['changed', 'invalid_section', 'missing_action', 'unavailable']).optional() });
const receiptEvidence = z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/), receipt: saveOutcome.nullable() });
const noteActions = z.object({ version: z.string().regex(/^[a-f0-9]{64}$/), actions: z.array(z.object({ text: z.string() })) });
const ids = z.object({ ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)).max(5) });

export function reviewAdapters(bb: BbPluginApi, signal: AbortSignal, consent: () => Promise<{ enabled: boolean; signal: AbortSignal }>) {
  const diagnose = (stage: string, category: string) => bb.log.warn('Inbox Zero ' + stage + ' ' + category);
  const call = <T extends z.ZodType>(pluginId: string, method: string, input: Parameters<typeof bb.sdk.plugins.callRpc>[0]['input'], outputSchema: T) =>
    bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) })
      .then(value => outputSchema.parse(value));
  const mail = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('fastmail', method, input, output);
  const gtd = <T extends z.ZodType>(method: string, input: Parameters<typeof call>[2], output: T) => call('gtd', method, input, output);
  async function targets() {
    const result: Array<z.infer<typeof destination> & { title: string }> = [];
    let complete = true;
    for (const kind of ['project', 'area'] as const) {
      let cursor: string | undefined;
      for (let pageNumber = 0; pageNumber < 8; pageNumber++) {
        try {
          const params = { limit: 100, ...(kind === 'project' ? { status: 'active' } : {}), ...(cursor ? { cursor } : {}) };
          const page = kind === 'project' ? await gtd('listProjects', params, projectPage) : await gtd('listAreas', params, areaPage);
          const rows = 'projects' in page ? page.projects : page.areas;
          result.push(...rows.map(row => ({ kind, id: row.id, title: row.title, source: page.source.id })));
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
  function captureText({ action, links }: Parameters<ReviewPorts['capture']>[0]) {
    const escaped = action.replace(/[\\`*_{}\[\]<>!~|]/g, '\\$&');
    return [escaped, ...links.map((url, index) => '[Email ' + (index + 1) + '](' + url + ')')].join(' ');
  }
  async function captureEvidence(effect: Parameters<ReviewPorts['capture']>[0], operationId: string) {
    const { target } = effect;
    const receipt = await call('obsidian', 'noteEvidence', {
      vaultId: target.source, path: target.id, operationId,
    }, receiptEvidence);
    const section = await gtd('readNoteActions', target, noteActions);
    if (section.version !== receipt.hash) throw new Error('The GTD note changed during read-back.');
    return { receipt: receipt.receipt, noteVersion: receipt.hash, actionPresent: section.actions.some(item => item.text === captureText(effect)) };
  }
  const ports: ReviewPorts = {
    diagnose,
    async queue(scope, offset) { return (await mail('inboxZeroQueue', { ...scope, offset }, ids)).ids; },
    async validateFolder(accountId, mailboxId) {
      const catalog = await mail('inboxZeroFolders', null, folders);
      return catalog.accountId === accountId && catalog.folders.some(folder => folder.id === mailboxId);
    },
    related: (accountId, emailId, query) => mail('inboxZeroRelated', { accountId, emailId, query }, relatedMatches),
    readOriginal:(accountId, emailId) => mail('inboxZeroOriginal', { accountId, emailId }, source.extend({ original })),
    readSource: (accountId, emailId) => mail('inboxZeroSourceState', { accountId, emailId }, source),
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
        const result = await gtd('changeNoteAction', { ...effect.target, operationId, change: { operation: 'add', text } }, captureResult);
        if (result.outcome === 'not_saved') {
          return result.reason === 'invalid_section' || result.reason === 'missing_action' ? 'permanent' : 'retryable';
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
    async setup() {
      const [catalog, destinations] = await Promise.all([
        mail('inboxZeroFolders', null, folders).catch(() => { diagnose('review_fastmail_folders', 'unavailable'); return undefined; }),
        targets(),
      ]);
      return { available: Boolean(catalog), ...(catalog ? { catalog } : {}), ...destinations };
    },
  };
}
