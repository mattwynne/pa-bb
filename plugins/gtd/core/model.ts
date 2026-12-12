import { z } from 'zod';

export const statuses = ['active', 'deferred', 'someday', 'done'] as const;
export const statusSchema = z.enum(statuses);
export const deferDate = z.iso.date().refine(date => !date.startsWith('0000-'), 'Use a real calendar date in YYYY-MM-DD form.');
export type ProjectStatus = z.infer<typeof statusSchema>;
export const areaIdsSchema = z.array(z.string().min(1).max(1024)).max(8);
export const projectSchema = z.object({
  // Backend-owned identity within the selected source, not a BB project ID.
  id: z.string().min(1).max(1024),
  title: z.string().min(1).max(240),
  status: statusSchema,
  deferUntil: deferDate.nullable().optional(),
  areaId: z.string().min(1).max(1024).optional(),
  areaIds: areaIdsSchema.optional(),
  /** Set when GTD could not yet bring the Obsidian note up to date. */
  obsidian: z.literal('not_updated').optional(),
  /** Why the note is not updated: a hold category such as conflict, and the owner's words for it. */
  obsidianReason: z.object({ code: z.string().min(1).max(64), text: z.string().min(1).max(400) }).strict().optional(),
  notePath: z.string().max(1024).optional(),
  /**
   * How a Done Project was marked Done, when GTD recorded it (Plan 077): when; `gtd` (GTD's pages, or a direct call to its
   * RPC), `agent` (with the thread it was asked from) or `note` (moved into the Done folder in Obsidian); what it did to the
   * linked threads, absent while GTD does not know; and the words the Project's page shows.
   */
  done: z.object({
    at: z.iso.datetime(), route: z.enum(['gtd', 'agent', 'note']), threadId: z.string().min(1).max(128).optional(),
    threads: z.union([z.object({ linked: z.number().int().nonnegative(), archived: z.number().int().nonnegative(),
      already: z.number().int().nonnegative(), leftOpen: z.number().int().nonnegative() }).strict(), z.literal('unconfirmed')]).optional(),
    words: z.string().min(1).max(600),
  }).strict().optional(),
}).strict();
export type Project = z.infer<typeof projectSchema>;
export function projectAreaIds(project?: Project): readonly string[] {
  return project?.areaIds ?? (project?.areaId ? [project.areaId] : []);
}
export const sourceSchema = z.object({
  backend: z.string().min(1).max(64), id: z.string().min(1).max(128),
  name: z.string().min(1).max(240), scope: z.string().min(1).max(1024),
  obsidian: z.object({ vault: z.string().min(1).max(240), root: z.string().max(1024) }).strict().optional(),
  observedAt: z.string(), lastSuccessfulSync: z.string().nullable(),
  sync: z.object({ connected: z.boolean(), enabled: z.boolean(), phase: z.string().max(64), failure: z.string().max(128).nullable() }).strict().nullable(),
}).strict();
export const warnings = ['invalid_project', 'invalid_area', 'source_partial', 'scan_limit', 'duplicate_id'] as const;
export type Warning = typeof warnings[number];
export const snapshotSchema = z.object({
  source: sourceSchema, projects: z.array(projectSchema).max(5000),
  complete: z.boolean(), warnings: z.array(z.enum(warnings)).max(warnings.length),
  malformedFrontmatter: z.array(z.string().min(1).max(1024)).max(12).optional(),
}).strict();
export type ProjectSnapshot = z.infer<typeof snapshotSchema>;

/** Only this port is needed to add another backend. Core never sees vaults or YAML. */
export interface ProjectBackend {
  readProjects(signal: AbortSignal): Promise<ProjectSnapshot>;
  checkAccess(signal: AbortSignal): Promise<void>;
}
export type BackendSelection = { key: string; backend: ProjectBackend };
export { errorCodes, GtdError, GtdStopping, refusedWhileStopping, safeError, shuttingDown, type ErrorCode } from '../domain/errors.ts';
export const listInput = z.object({ status: z.enum(['all', ...statuses]).optional(), limit: z.number().int().min(1).max(200).optional(), cursor: z.string().uuid().optional() }).strict();
export type ListInput = z.infer<typeof listInput>;
export const countsSchema = z.object({ active: z.number().int().nonnegative(), deferred: z.number().int().nonnegative(), someday: z.number().int().nonnegative(), done: z.number().int().nonnegative() }).strict();
export const pageSchema = z.object({
  source: sourceSchema, projects: z.array(projectSchema).max(200),
  coverage: z.enum(['complete', 'partial']), warnings: z.array(z.enum(warnings)).max(warnings.length),
  malformedFrontmatter: z.array(z.string().min(1).max(1024)).max(12).optional(),
  totalProjects: z.number().int().nonnegative().nullable(),
  matchedProjects: z.number().int().nonnegative().nullable(), counts: countsSchema.nullable(),
  nextCursor: z.string().uuid().nullable(),
  consistency: z.literal('Per-project local observations, not an atomic source snapshot. Sync timestamps do not verify cloud or device delivery.'),
}).strict();
export type ProjectPage = z.infer<typeof pageSchema>;

/** An Area of focus. A child Area, a nested note a Project is filed in, names its parent. */
export const areaSchema = projectSchema.omit({ status: true, deferUntil: true, areaId: true, areaIds: true, done: true })
  .extend({ parentId: z.string().min(1).max(1024).optional() });
export type Area = z.infer<typeof areaSchema>;
export const areaSnapshotSchema = snapshotSchema.omit({ projects: true }).extend({ areas: z.array(areaSchema).max(5000) });
export type AreaSnapshot = z.infer<typeof areaSnapshotSchema>;
export interface AreaBackend {
  readAreas(signal: AbortSignal): Promise<AreaSnapshot>;
  checkAccess(signal: AbortSignal): Promise<void>;
}
export type AreaBackendSelection = { key: string; backend: AreaBackend };
export const areaListInput = listInput.omit({ status: true });
export type AreaListInput = z.infer<typeof areaListInput>;
export const areaPageSchema = pageSchema.omit({ projects: true, totalProjects: true, matchedProjects: true, counts: true, consistency: true }).extend({
  areas: z.array(areaSchema).max(200), totalAreas: z.number().int().nonnegative().nullable(),
  consistency: z.literal('Per-area local observations, not an atomic source snapshot. Sync timestamps do not verify cloud or device delivery.'),
});
export type AreaPage = z.infer<typeof areaPageSchema>;
