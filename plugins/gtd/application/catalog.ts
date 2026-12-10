/** What GTD has not yet written, by reason: never names or content. */
type Failures = unknown;
/** A Project GTD has projected to its note, and whether its import could read the note's Areas. */
type Projected = { project: { id: string; title: string }; path: string; areasRead: boolean };

/** What the catalog operations read: GTD's stores, its imports and readiness, its job record and the projector's check. */
export type CatalogPorts<Scope, Areas, Note extends Projected> = {
  ready: { imports(): number; areas(): boolean; people(): boolean; profiles(): boolean; standards(): boolean; conversations(): boolean };
  /** Each one-time import's state, and the import run as a dry run that changes nothing. */
  imports: { states(): Record<'catalogImport' | 'areaImport' | 'peopleImport' | 'profileFill' | 'standardImport' | 'conversationImport' | 'threadLinkImport', object>;
    dryRun(signal: AbortSignal): Promise<unknown> };
  jobs: { status(imported: boolean): unknown };
  catalog: { scope(): Scope | undefined; store: { list(): unknown[] }; pendingCount(): number; failures(): Failures; revision(): string;
    projectedNotes(): Note[] };
  areaCatalog: Areas & { imported(): boolean; listed(): unknown[]; pendingCount(): number; failures(): Failures; standardCounts(): object;
    standardFailures(): Failures; revision(): number };
  peopleCatalog: { counts(): object; pendingCount(): number; failures(): Failures; profileCounts(): object; revision(): number };
  conversationCatalog: { counts(): object; failures(): Failures; revision(): number };
  listings: { counts(): unknown };
  /** GTD's record of its thread links, in counts, once imported. */
  threadLinks: { status(): unknown };
  /** Why projecting each Project would change its note, read from Obsidian; with the Areas once GTD has imported them. */
  projector(scope: Scope, areas?: Areas): { check(records: NoInfer<Note>[], signal: AbortSignal): Promise<{ id: string; reason: string }[]> };
  /** The Area a reference names in GTD's catalog, by its ID or a path it has had. */
  area(ref: { source: string; id: string }): { area: { id: string } } | undefined;
  lifetime: AbortSignal;
};

/** GTD's health as `bb gtd catalog` reports it, and the revision the panel polls: each spans every subject. */
export function catalogOperations<Scope, Areas, Note extends Projected>(ports: CatalogPorts<Scope, Areas, Note>) {
  const { ready, imports, catalog, areaCatalog, peopleCatalog, conversationCatalog } = ports;
  return {
    /** Whether GTD serves each dataset from its own catalog, and what Obsidian has not yet caught up on. */
    status() {
      const { catalogImport, conversationImport, areaImport, standardImport, peopleImport, profileFill, threadLinkImport } = imports.states();
      const imported = !!catalog.scope();
      const areas = areaCatalog.imported();
      return { ...catalogImport, state: imported ? 'imported' : (catalogImport as { state: string }).state,
        checks: ports.jobs.status(ready.imports() === 7), ...(imported && { projects: catalog.store.list().length, awaitingObsidian: catalog.pendingCount(),
          notUpdated: catalog.failures(), conversations: ready.conversations() ? { state: 'imported', ...conversationCatalog.counts(),
            notUpdated: conversationCatalog.failures() } : conversationImport }),
        areas: areas ? { ...areaImport, state: 'imported', areas: areaCatalog.listed().length,
          awaitingObsidian: areaCatalog.pendingCount(), notUpdated: areaCatalog.failures(),
          standards: ready.standards() ? { state: 'imported', ...areaCatalog.standardCounts(), notUpdated: areaCatalog.standardFailures() }
            : standardImport } : areaImport,
        listings: ports.listings.counts(), threadLinkImport, threadLinks: ports.threadLinks.status(),
        people: ready.people() ? { ...peopleImport, state: 'imported', ...peopleCatalog.counts(),
          awaitingObsidian: peopleCatalog.pendingCount(), notUpdated: peopleCatalog.failures(),
          profiles: ready.profiles() ? { state: 'filled', ...peopleCatalog.profileCounts() } : profileFill } : peopleImport };
    },
    /**
     * The Projects whose notes differ from what GTD would project. Before the import, a dry run of it. After, each
     * projected Project against its note; a finding about Areas GTD never read is information. Reads only.
     */
    async check() {
      const signal = AbortSignal.any([ports.lifetime, AbortSignal.timeout(180_000)]);
      const scope = catalog.scope();
      if (!scope) return imports.dryRun(signal);
      const records = catalog.projectedNotes();
      const byId = new Map(records.map(record => [record.project.id, record]));
      const found = (await ports.projector(scope, ready.areas() ? areaCatalog : undefined).check(records, signal))
        .map(({ id, reason }) => ({ title: byId.get(id)!.project.title, reason, unread: !byId.get(id)!.areasRead }));
      const information = found.filter(row => row.unread && row.reason.startsWith('area_'));
      return { state: 'checked', projects: records.length,
        problems: found.filter(row => !information.includes(row)).map(({ title, reason }) => ({ title, reason })),
        information: information.map(({ title, reason }) => ({ title, reason })) };
    },
    /** The ID of the Area a panel link names; none before GTD has imported the Areas. */
    areaReference: (ref: { source: string; id: string }) => ready.areas() ? ports.area(ref)?.area.id ?? null : null,
    /** One number that changes whenever any subject the panel shows changes; null before the one-time import. */
    revision() {
      if (!catalog.scope()) return null;
      const [epoch, value] = catalog.revision().split(':');
      return `${epoch}:${Number(value) + areaCatalog.revision() + (ready.areas() ? 1 : 0) + peopleCatalog.revision() + (ready.people() ? 1 : 0) + (ready.profiles() ? 1 : 0) +
        conversationCatalog.revision() + (ready.conversations() ? 1 : 0)}`;
    },
  };
}

/** What checking owner identities needs: write admission and the ownership adapter's sync. */
export type OwnershipSyncPorts<Result> = {
  writes: { withWrite<T>(run: () => Promise<T>): Promise<T>; lifetime: AbortSignal };
  sync(path: string | undefined, source: string | undefined, offset: number, signal: AbortSignal, kind: 'project' | 'area'): Promise<Result>;
};

/** Check owner identities and reconcile pending TODO delivery for one owner or a page of them, within 90 s, as one write. */
export const ownershipSync = <Result>({ writes, sync }: OwnershipSyncPorts<Result>) =>
  (selection: { path?: string; source?: string; offset?: number; kind: 'project' | 'area' }, caller?: AbortSignal) => {
    const signal = AbortSignal.any([caller ?? writes.lifetime, writes.lifetime, AbortSignal.timeout(90_000)]);
    return writes.withWrite(() => sync(selection.path, selection.source, selection.offset ?? 0, signal, selection.kind));
  };
