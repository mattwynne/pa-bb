import { z } from 'zod';
import { checkNames, controlNames, surfaces, visibilityStates, type Check, type HidingReport } from './diagnostics.ts';
import { isMode, modes, type Mode } from './mode.ts';

const modeSchema = z.enum(modes);
const windowId = z.string().regex(/^[0-9a-f]{32}$/);
const diagnostics = z.object({
  hidden: z.array(z.enum(controlNames)).max(controlNames.length),
  failed: z.array(z.enum(checkNames)).max(checkNames.length),
  surface: z.enum(surfaces),
  visibility: z.enum(visibilityStates),
}).strict();
export const setInput = z.object({ mode: modeSchema }).strict();
export const windowInput = z.union([
  z.object({ windowId, diagnostics, mode: modeSchema.optional() }).strict(),
  z.object({ windowId, closed: z.literal(true) }).strict(),
]);

type Stage = 'get_mode' | 'set_mode' | 'delete_device_records';
type Failure = 'storage_unavailable' | 'invalid_mode';
type Store = {
  get(key: string): Promise<unknown>;
  set(key: string, mode: Mode): Promise<void>;
  delete(key: string): Promise<void>;
};
const modeKey = 'mode-v1';
export const reportLifetimeMs = 120_000;
const maxReports = 100;
const expectedChecks = new Set<Check>(['personal_project_pending', 'permission_auto_pending', 'permission_auto_unavailable']);

export function sharedMode(
  store: Store,
  warn: (stage: Stage, category: Failure) => void,
  warnCheck: (check: Check) => void,
  now = Date.now,
) {
  const lastFailure = new Map<Stage, Failure>();
  const reports = new Map<string, { diagnostics: HidingReport; observedAt: number }>();

  async function run<T>(stage: Stage, action: (invalid: () => never) => Promise<T>): Promise<T> {
    let category: Failure = 'storage_unavailable';
    try {
      const value = await action(() => {
        category = 'invalid_mode';
        throw new Error();
      });
      lastFailure.delete(stage);
      return value;
    } catch {
      if (lastFailure.get(stage) !== category) {
        lastFailure.set(stage, category);
        warn(stage, category);
      }
      throw new Error('PA Mode could not access the shared setting. Check the plugin status in BB.');
    }
  }

  function expireReports(timestamp: number) {
    for (const [id, report] of reports) {
      if (report.observedAt + reportLifetimeMs <= timestamp) reports.delete(id);
    }
  }

  return {
    retireDevices: () => run('delete_device_records', () => store.delete('devices-v1')),
    get: () => run('get_mode', async invalid => {
      const saved = await store.get(modeKey);
      if (saved == null) return 'simple' as const;
      return isMode(saved) ? saved : invalid();
    }),
    set: (mode: Mode) => run('set_mode', async () => {
      await store.set(modeKey, mode);
      return mode;
    }),
    observe(id: string, diagnostics: HidingReport) {
      const timestamp = now();
      expireReports(timestamp);
      const previous = reports.get(id)?.diagnostics;
      const hidden = [...new Set(diagnostics.hidden)];
      const failed = [...new Set(diagnostics.failed)];
      reports.delete(id);
      reports.set(id, { diagnostics: { ...diagnostics, hidden, failed }, observedAt: timestamp });
      if (reports.size > maxReports) reports.delete(reports.keys().next().value!);
      for (const check of failed) {
        if (!expectedChecks.has(check) && !previous?.failed.includes(check)) warnCheck(check);
      }
    },
    close: (id: string) => { reports.delete(id); },
    diagnostics() {
      expireReports(now());
      return Object.fromEntries(Array.from(reports, ([id, { diagnostics, observedAt }]) =>
        [id, { ...diagnostics, observedAt: new Date(observedAt).toISOString() }]));
    },
  };
}
