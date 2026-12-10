import { leadingEmoji } from '../core/project-emoji.ts';
import { actionCommands } from '../core/action-tools.ts';
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { connectedVaults } from '../adapters/obsidian.ts';
import { browseInput, safeChangeError } from '../core/project-changes.ts';
import { reference } from '../contract.ts';
import { areaListInput } from '../core/model.ts';
import type { AreaPage } from '../core/model.ts';
import { listInput, safeError, statuses } from '../core/model.ts';
import type { ProjectPage } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import type { ProjectSurface } from './projects.ts';
import type { ActionSurface } from './actions.ts';
import type { InventorySurface } from './inventory.ts';

export function formatProjects(page: ProjectPage): string {
  const out = [`${JSON.stringify(page.source.name)} — ${JSON.stringify(page.source.scope)}`, page.coverage === 'complete'
    ? `${page.totalProjects} projects; ${page.matchedProjects} match this filter.`
    : 'PARTIAL LIST — totals are unconfirmed. Check project frontmatter and source status.'];
  for (const status of statuses) {
    const rows = page.projects.filter(project => project.status === status);
    if (!rows.length) continue;
    out.push('', `${status[0].toUpperCase() + status.slice(1)}${page.counts ? ` (${page.counts[status]})` : ''}`);
    for (const project of rows) out.push(`- ${JSON.stringify(project.title)} [${JSON.stringify(project.id)}]`);
  }
  if (!page.projects.length) out.push('No matching projects in this page. Check the configured folder if unexpected.');
  if (page.warnings.length) out.push('', `Warnings: ${page.warnings.join(', ')}`);
  for (const path of page.malformedFrontmatter ?? []) out.push(`Fix invalid frontmatter in ${JSON.stringify(path)}`);
  if (page.nextCursor) out.push('', `More projects: bb gtd projects --cursor ${page.nextCursor}`);
  out.push('', page.consistency);
  return out.join('\n') + '\n';
}
export function formatAreas(page: AreaPage): string {
  const out = [`${JSON.stringify(page.source.name)} — ${JSON.stringify(page.source.scope)}`, page.coverage === 'complete' ? `${page.totalAreas} areas.` : 'PARTIAL LIST — totals are unconfirmed. Check area frontmatter and source status.'];
  for (const area of page.areas) out.push(`- ${JSON.stringify(area.title)} [${JSON.stringify(area.id)}]`);
  if (!page.areas.length) out.push('No areas in this page. Check the configured folder if unexpected.');
  if (page.warnings.length) out.push(`Warnings: ${page.warnings.join(', ')}`);
  for (const path of page.malformedFrontmatter ?? []) out.push(`Fix invalid frontmatter in ${JSON.stringify(path)}`);
  if (page.nextCursor) out.push(`More areas: bb gtd areas --cursor ${page.nextCursor}`);
  out.push(page.consistency);
  return out.join('\n') + '\n';
}
export function gtdCli(guarded: BbPluginApi, gtd: Gtd, { list, listAreas, runPrefix, browseAreaTargets }: ProjectSurface,
  { actionPorts, mutationQueue }: ActionSurface, { actionBrowseCommands }: InventorySurface) {
  const { jobs, writes, diagnose, catalog, areaCatalog, peopleCatalog, conversationCatalog, listings, ready, production, sync, imports } = gtd;
  const ownershipSelection = {
    project: { type: 'string', description: 'Exact Project note path' },
    area: { type: 'string', description: 'Exact Area landing note path' },
    source: { type: 'string', description: 'Exact mirror source, when a path exists in more than one source' },
    offset: { type: 'integer', min: 0, max: 1_000_000, description: 'Continue at the returned nextOffset' },
  } as const;
  return defineCli({ name: 'gtd', summary: 'Manage personal GTD projects, areas, and actions', commands: {
    'catalog status': cliCommand({ summary: 'Show whether GTD serves Projects from its own catalog and what Obsidian has not yet caught up on',
      async run() {
        const { catalogImport, conversationImport, areaImport, standardImport, peopleImport, profileFill } = imports.states();
        const imported = !!catalog.scope();
        const areas = areaCatalog.imported();
        return { exitCode: 0, stdout: JSON.stringify({ ...catalogImport, state: imported ? 'imported' : catalogImport.state,
          checks: jobs.status(ready.imports() === 6), ...(imported && { projects: catalog.store.list().length, awaitingObsidian: catalog.pendingCount(),
            notUpdated: catalog.failures(), conversations: ready.conversations() ? { state: 'imported', ...conversationCatalog.counts(),
              notUpdated: conversationCatalog.failures() } : conversationImport }),
          areas: areas ? { ...areaImport, state: 'imported', areas: areaCatalog.listed().length,
            awaitingObsidian: areaCatalog.pendingCount(), notUpdated: areaCatalog.failures(),
            standards: ready.standards() ? { state: 'imported', ...areaCatalog.standardCounts(), notUpdated: areaCatalog.standardFailures() }
              : standardImport } : areaImport,
          listings: listings.counts(),
          people: ready.people() ? { ...peopleImport, state: 'imported', ...peopleCatalog.counts(),
            awaitingObsidian: peopleCatalog.pendingCount(), notUpdated: peopleCatalog.failures(),
            profiles: ready.profiles() ? { state: 'filled', ...peopleCatalog.profileCounts() } : profileFill } : peopleImport }) };
      },
    }),
    'catalog check': cliCommand({ summary: 'List Projects whose notes differ from what GTD would project, before or after the import. Reads only.',
      async run() {
        const signal = AbortSignal.any([writes.lifetime, AbortSignal.timeout(180_000)]);
        const scope = catalog.scope();
        if (!scope) return { exitCode: 0, stdout: JSON.stringify(await imports.checkCatalog(signal, true)) };
        // After the import, compare each projected Project with its note. Areas GTD never read are information.
        const records = catalog.projectedNotes();
        const byId = new Map(records.map(record => [record.project.id, record]));
        const found = (await sync.projector(scope, ready.areas() ? areaCatalog : undefined).check(records, signal))
          .map(({ id, reason }) => ({ title: byId.get(id)!.project.title, reason, unread: !byId.get(id)!.areasRead }));
        const information = found.filter(row => row.unread && row.reason.startsWith('area_'));
        return { exitCode: 0, stdout: JSON.stringify({ state: 'checked', projects: records.length,
          problems: found.filter(row => !information.includes(row)).map(({ title, reason }) => ({ title, reason })),
          information: information.map(({ title, reason }) => ({ title, reason })) }) };
      },
    }),
    'ownership status': cliCommand({ summary: 'Read durable TODO ownership and delivery status',
      options: ownershipSelection, async run({ options: { project, area, source, offset } }) {
        const path = project ?? area;
        if (project && area || !path && source || path && offset)
          throw new PluginCliError('Use --source with one --project or --area path, or page with --offset.', { code: 'invalid_input' });
        const result = production.status(path, source, offset, area ? 'area' : 'project');
        return { exitCode: result.state === 'held' ? 2 : 0, stdout: JSON.stringify(result) };
      } }),
    'ownership sync': cliCommand({ summary: 'Check owner identities and reconcile pending TODO delivery',
      options: ownershipSelection, async run({ options: { project, area, source, offset } }, context) {
        const path = project ?? area;
        if (project && area || !path && source || path && offset)
          throw new PluginCliError('Use --source with one --project or --area path, or page with --offset.', { code: 'invalid_input' });
        const signal = AbortSignal.any([context.signal ?? writes.lifetime, writes.lifetime, AbortSignal.timeout(90_000)]);
        const result = await writes.withWrite(() => production.sync(path, source, offset ?? 0, signal, area ? 'area' : 'project'));
        return { exitCode: result.state === 'held' || result.state === 'multiple' && result.owners.some(row => row.state === 'held') ? 2 : 0,
          stdout: JSON.stringify(result) };
      } }),
    ...actionCommands(actionPorts),
    'mutations needing-attention': cliCommand({ summary: 'List accepted project and action commands that need attention', async run() {
      return { exitCode: 0, stdout: JSON.stringify(mutationQueue.attention()) };
    } }),
    ...actionBrowseCommands,
    'prefix-project-emoji': cliCommand({ summary: 'Prefix one confirmed project title with a model-selected emoji',
      options: {
        source: { type: 'string', required: true, description: 'Exact source from bb gtd projects --json' },
        id: { type: 'string', required: true, description: 'Exact project ID from bb gtd projects --json' },
        json: { type: 'boolean', description: 'Emit structured outcome and recovery plan, if present' },
      },
      async run({ options }, context) {
        const input = reference.safeParse({ source: options.source, id: options.id });
        if (!input.success) throw new PluginCliError('Invalid GTD source or project ID.', { code: 'invalid_input' });
        const result = await runPrefix(input.data, context.signal ?? AbortSignal.timeout(30_000));
        const success = result.state === 'renamed' || result.state === 'skipped';
        return { exitCode: success ? 0 : 2,
          stdout: options.json ? JSON.stringify(result) : `${result.state}: ${JSON.stringify(result.id)}${'message' in result ? `\n${result.message}` : ''}` };
      },
    }),
    'prefix-active-projects': cliCommand({ summary: 'Prefix up to five unprefixed titles from the active GTD inventory',
      options: {
        limit: { type: 'integer', min: 1, max: 5, required: true, description: 'Maximum projects to attempt, from 1 to 5' },
        json: { type: 'boolean', description: 'Emit structured outcomes and recovery plans' },
      },
      async run({ options }, context) {
        const signal = AbortSignal.any([context.signal ?? writes.lifetime, AbortSignal.timeout(120_000)]);
        const targets: z.infer<typeof reference>[] = [];
        const owner = context.threadId ?? 'cli';
        // Collect a bounded selection before starting any moves.
        let cursor: string | undefined;
        try {
          do {
            const page = await list({ status: 'active', cursor }, signal, owner);
            if (page.coverage !== 'complete') throw new PluginCliError('Active inventory is incomplete.', { code: 'partial_inventory' });
            for (const project of page.projects) {
              if (!leadingEmoji(project.title)) targets.push({ source: page.source.id, id: project.id });
              if (targets.length >= options.limit) break;
            }
            cursor = page.nextCursor ?? undefined;
          } while (cursor && targets.length < options.limit);
        } catch (error) {
          if (error instanceof PluginCliError) throw error;
          const safe = safeError(error, signal);
          throw new PluginCliError(safe.message, { code: safe.code, hint: safe.hint });
        }
        const results: Awaited<ReturnType<typeof runPrefix>>[] = [];
        let exitCode = 0;
        for (const target of targets) {
          const result = await runPrefix(target, signal);
          results.push(result);
          if (result.state !== 'renamed' && result.state !== 'skipped') { exitCode = 2; break; }
        }
        const stdout = options.json ? JSON.stringify({ results })
          : results.map(result => `${result.state}: ${JSON.stringify(result.id)}${'message' in result ? `\n${result.message}` : ''}`).join('\n');
        return { exitCode, stdout: stdout || 'No active projects without an emoji prefix.' };
      },
    }),
    'area-targets': cliCommand({summary:'Browse exact Area note targets, including nested notes',options:{folder:{type:'string',description:'Full folder path returned by a previous browse'},offset:{type:'integer',min:0,max:5000,description:'Continue at returned nextOffset'},json:{type:'boolean',description:'Emit structured target paths'}},async run(input,context){try{const {json,...args}=input.options;const result=await browseAreaTargets(browseInput.parse(args));return {exitCode:0,stdout:json?JSON.stringify(result):[...result.entries.map(e=>`${e.kind}: ${e.path}`),...(result.nextOffset===null?[]:[`Continue with --offset ${result.nextOffset}`])].join('\n')};}catch(e){throw new PluginCliError(safeChangeError(e),{code:'source_unavailable'});}}}),
    areas: cliCommand({ summary: 'List areas of focus from the Areas folder', options: {
      limit: { type: 'integer', min: 1, max: 200, description: 'Areas per page, 1–200 (default 200); output may page earlier at 48 KB' },
      cursor: { type: 'string', description: 'Continue a returned listing; expires after five idle minutes' },
      json: { type: 'boolean', description: 'Emit structured areas, total, source evidence and cursor' },
    }, async run(input, context) {
      const { json, ...query } = input.options;
      const valid = areaListInput.safeParse(query);
      if (!valid.success) throw new PluginCliError('Invalid area listing options.', { code: 'invalid_input', hint: 'Run bb gtd areas --help.' });
      try { const result = await listAreas(valid.data, context.signal ?? AbortSignal.timeout(30000), context.threadId ?? 'cli'); return { exitCode: result.coverage === 'partial' ? 2 : 0, stdout: json ? JSON.stringify(result) : formatAreas(result) }; }
      catch (error) { const safe = safeError(error, context.signal); throw new PluginCliError(safe.message, { code: safe.code, hint: safe.hint }); }
    } }),
    sources: cliCommand({ summary: 'List connected Obsidian vault IDs for GTD setup (read-only)', options: { json: { type: 'boolean', description: 'Emit machine-readable sources' } }, async run(input, context) {
      try {
        const vaults = await connectedVaults(guarded.sdk, context.signal ?? AbortSignal.timeout(30000));
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ backend: 'obsidian', sources: vaults }) : vaults.length ? vaults.map(vault => `${vault.id}\t${JSON.stringify(vault.name)}\t${vault.available ? 'locally available' : 'unavailable'}`).join('\n') + '\n' : 'No connected vaults. Connect a vault in Obsidian settings first.\n' };
      } catch (error) { const safe = safeError(error, context.signal); diagnose('sources', safe.code); throw new PluginCliError(safe.message, { code: safe.code, hint: safe.hint }); }
    } }),
    projects: cliCommand({ summary: 'List projects, grouped by status; defaults to all statuses', options: {
      status: { type: 'enum', values: ['all', ...statuses], description: 'Filter by Project status' },
      limit: { type: 'integer', min: 1, max: 200, description: 'Projects per page, 1–200 (default 200); output may page earlier at 48 KB' },
      cursor: { type: 'string', description: 'Continue a returned listing without rescanning; expires after five idle minutes' },
      json: { type: 'boolean', description: 'Emit structured projects, counts, source evidence, and continuation cursor' },
    }, async run(input, context) {
      // The CLI's json formatting flag is not a listing filter.
      const { json, ...query } = input.options;
      const valid = listInput.safeParse(query);
      if (!valid.success) throw new PluginCliError('Invalid project listing options.', { code: 'invalid_input', hint: 'Run bb gtd projects --help.' });
      try { const result = await list(valid.data, context.signal ?? AbortSignal.timeout(30000), context.threadId ?? 'cli'); return { exitCode: result.coverage === 'partial' ? 2 : 0, stdout: json ? JSON.stringify(result) : formatProjects(result) }; }
      catch (error) { const safe = safeError(error, context.signal); throw new PluginCliError(safe.message, { code: safe.code, hint: safe.hint }); }
    } }),
  } });
}
