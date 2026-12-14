import { mailProvider } from '../domain/mail-links.ts';
import type { Conversation, ProjectConversations, ThreadIdentity } from './correspondence.ts';
import { projectionPollSeconds } from '../domain/projection.ts';

type Mark = { at: number; ids: string[] } | null;
type Baseline = { latest: Mark; drafts: string[] };
type Observation = Baseline & { url: string; identity: ThreadIdentity; sent: string[] };
type ActiveProject = { id: string; title: string; links: Conversation[] };

export function fastmailProjectionProjects(projects: { id: string; title: string; status: string }[],
  conversations: (id: string) => Conversation[], accountId: string): ActiveProject[] {
  return projects.filter(project => project.status === 'active').flatMap(({ id, title }) => {
    const links = conversations(id).filter(row => {
      if (row.identity) return row.identity.provider === 'fastmail' && row.identity.accountId === accountId;
      return mailProvider(row.url) === 'fastmail' && new URL(row.url).searchParams.get('u') === accountId.slice(1);
    });
    return links.length ? [{ id, title, links }] : [];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** An older last message cannot move the watermark backwards. Keep all IDs at the same provider timestamp. */
function advance(previous: Mark | undefined, latest: Mark): { mark: Mark; arrived: boolean } {
  if (previous === undefined) return { mark: latest, arrived: false };
  if (!latest || (previous && latest.at < previous.at)) return { mark: previous, arrived: false };
  if (!previous || latest.at > previous.at) return { mark: latest, arrived: true };
  const ids = [...new Set([...previous.ids, ...latest.ids])];
  return ids.length > previous.ids.length ? { mark: { at: latest.at, ids }, arrived: true }
    : { mark: previous, arrived: false };
}

type Baselines = {
  baseline<T>(identity: ThreadIdentity): T | undefined;
  saveBaseline(identity: ThreadIdentity, latest: unknown): void;
  identify(projectId: string, url: string, identity: ThreadIdentity): void;
};

/** The caller commits identity binding, watermark and all project state changes in the same transaction. */
export function observeFastmail(projects: ActiveProject[], observations: Observation[],
  store: Baselines, commands: Pick<ProjectConversations, 'unsnooze'>, accountId: string, newId: () => string) {
  const byUrl = new Map(observations.filter(row => row.identity.accountId === accountId).map(row => [row.url, row]));
  const arrivals = new Map<string, boolean>();
  for (const project of projects) {
    for (const link of project.links) {
      const observed = byUrl.get(link.url);
      if (!observed) continue;
      const { identity, latest, drafts, sent } = observed;
      if (link.identity && (link.identity.threadId !== identity.threadId || link.identity.accountId !== identity.accountId)) continue;
      if (!link.identity) store.identify(project.id, link.url, identity);
      if (!arrivals.has(identity.threadId)) {
        const previous = store.baseline<Baseline>(identity);
        const { mark, arrived } = advance(previous?.latest, latest);
        // JMAP submission can move an existing draft to Sent without changing its immutable receivedAt.
        const sentIds = new Set(sent);
        const sentDraft = previous?.drafts.some(id => sentIds.has(id)) ?? false;
        arrivals.set(identity.threadId, arrived || sentDraft);
        if (!previous || mark !== previous.latest || JSON.stringify(drafts) !== JSON.stringify(previous.drafts))
          store.saveBaseline(identity, { latest: mark, drafts });
      }
      if (arrivals.get(identity.threadId) && link.state !== 'active')
        commands.unsnooze({ requestId: 'fastmail-arrival:' + newId(), projectId: project.id, url: link.url });
    }
  }
}

export function fastmailPollMs(value: string | undefined) {
  const seconds = value && /^\d+$/.test(value) ? Number(value) : NaN;
  const { min, max, default: fallback } = projectionPollSeconds;
  return (seconds >= min && seconds <= max ? seconds : fallback) * 1000;
}

/** Serialize passes. A change during a pass queues the next pass independently of the poll clock. */
export function fastmailProjectionLoop(run: () => Promise<void>, pollMs: () => number | null, signal: AbortSignal,
  failed: () => void, schedule = setTimeout, cancel = clearTimeout) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;
  let immediate = false;
  const queue = (delay: number | null) => {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    if (signal.aborted || delay === null || pollMs() === null) return;
    immediate = delay === 0;
    timer = schedule(() => {
      timer = undefined;
      running = true;
      pending = false;
      void Promise.resolve().then(run).catch(() => { if (!signal.aborted) failed(); }).finally(() => {
        running = false;
        queue(pending ? 0 : pollMs());
      });
    }, delay);
    timer.unref?.();
  };
  signal.addEventListener('abort', () => { if (timer !== undefined) cancel(timer); }, { once: true });
  return {
    wake() { if (running) pending = true; else queue(0); },
    reschedule() { if (!running && !(timer !== undefined && immediate)) queue(pollMs()); },
  };
}
