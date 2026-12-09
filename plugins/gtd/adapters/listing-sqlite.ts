import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AreaTarget, ContextDefinition, ListingCopy, ListingStore } from '../application/listings.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;

/** GTD's copies of the Contexts and Areas folder listings, beside its other tables. */
export function sqliteListingStore(db: Db): ListingStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_listing_copies (kind TEXT PRIMARY KEY, source TEXT NOT NULL, folder TEXT NOT NULL, copied_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_context_copies (name TEXT PRIMARY KEY, color TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_target_copies (path TEXT PRIMARY KEY, kind TEXT NOT NULL) STRICT;
  `);
  const scope = (kind: string) => db.prepare<[string], { source: string; folder: string }>(
    'SELECT source, folder FROM gtd_listing_copies WHERE kind = ?').get(kind);
  const record = (kind: string, { source, folder }: ListingCopy<unknown>) =>
    db.prepare('INSERT OR REPLACE INTO gtd_listing_copies VALUES (?, ?, ?, ?)').run(kind, source, folder, Date.now());
  return {
    transaction: run => db.transaction(run).immediate(),
    contexts() {
      const found = scope('contexts');
      return found && { ...found, items: db.prepare<[], ContextDefinition>('SELECT name, color FROM gtd_context_copies').all()
        .sort((a, b) => a.name.localeCompare(b.name)) };
    },
    putContexts(copy) {
      db.prepare('DELETE FROM gtd_context_copies').run();
      for (const { name, color } of copy.items) db.prepare('INSERT INTO gtd_context_copies VALUES (?, ?)').run(name, color);
      record('contexts', copy);
    },
    targets() {
      const found = scope('area_targets');
      return found && { ...found, items: db.prepare<[], AreaTarget>('SELECT path, kind FROM gtd_area_target_copies').all()
        .sort((a, b) => a.path.localeCompare(b.path, 'en')) };
    },
    putTargets(copy) {
      db.prepare('DELETE FROM gtd_area_target_copies').run();
      for (const { path, kind } of copy.items) db.prepare('INSERT INTO gtd_area_target_copies VALUES (?, ?)').run(path, kind);
      record('area_targets', copy);
    },
  };
}

/** The same copies in memory. A failed transaction restores the previous state. */
export function memoryListingStore(): ListingStore {
  let copies: { contexts?: ListingCopy<ContextDefinition>; targets?: ListingCopy<AreaTarget> } = {};
  return {
    transaction(run) {
      const saved = structuredClone(copies);
      try { return run(); } catch (error) { copies = saved; throw error; }
    },
    contexts: () => structuredClone(copies.contexts),
    putContexts(copy) { copies.contexts = structuredClone({ ...copy, items: [...copy.items].sort((a, b) => a.name.localeCompare(b.name)) }); },
    targets: () => structuredClone(copies.targets),
    putTargets(copy) { copies.targets = structuredClone({ ...copy, items: [...copy.items].sort((a, b) => a.path.localeCompare(b.path, 'en')) }); },
  };
}
