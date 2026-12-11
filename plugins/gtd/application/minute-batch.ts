/**
 * The order and size of the minute's TODO batch, and where the rotation resumes (Plans 058, 061 and 062). Notes whose
 * listed Area or defer date changed go first, then notes whose TODO section settled, then owners GTD has its own Action
 * changes to write to, sharing `frontLimit` places; the rotation's page follows. No I/O: owners are anything with a
 * generation, and come back as the same objects.
 */

/** How many owners the front of the minute's batch takes at most: notes edited, settled, or with GTD's change to write. */
export const frontLimit = 16;
/** How many owner notes the rotation reads each minute, after the front of the batch. */
export const rotationPage = 16;

type Owner = { generation: string };

/**
 * The minute's batch from the notes edited, the notes settled, the owners whose GTD change can be written (by generation,
 * with `rowOf` to fetch the owner of each one that is not already in front) and the rotation's page (one more than
 * `rotationPage` when more follow). `writing` is the owners with GTD's change that got a place.
 */
export function minuteBatch<T extends Owner>(edited: T[], settled: T[], own: string[], rowOf: (generation: string) => T, page: T[]) {
  const first = [...edited, ...settled.filter(row => !edited.some(other => other.generation === row.generation))];
  const owned = own.filter(generation => !first.some(row => row.generation === generation)).map(rowOf);
  const front = [...first, ...owned].slice(0, frontLimit);
  const writing = owned.filter(row => front.includes(row));
  const pageRows = page.slice(0, rotationPage);
  const rest = pageRows.filter(row => !front.some(other => other.generation === row.generation));
  return { front, writing, pageRows, rest, rows: [...front, ...rest] };
}

/**
 * Where the rotation resumes after a minute that inspected `inspected` owners of its batch. A minute the front used up
 * resumes where it stopped; the rotation starts again only after its last page. A minute cut short before anything was
 * read keeps its place.
 */
export function rotationResumes<T>(batch: { front: unknown[]; pageRows: T[]; rest: T[] }, at: { offset: number; pageLength: number;
  inspected: number; aborted: boolean }) {
  const { front, pageRows, rest } = batch;
  const done = Math.max(0, at.inspected - front.length);
  const advanced = done === rest.length ? pageRows.length : pageRows.indexOf(rest[done]!);
  const more = at.pageLength > advanced && (advanced > 0 || front.length > 0);
  return more ? at.offset + advanced : at.aborted ? at.offset : 0;
}
