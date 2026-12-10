import { z } from 'zod';
import { checkNames, controlNames, surfaces, visibilityStates, type Check } from './diagnostics.ts';
import { deviceIdPattern, modes, type Mode } from './mode.ts';

const mode = z.enum(modes);
const id = z.string().regex(deviceIdPattern).toLowerCase();
const name = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} .·_-]+$/u);
const diagnostics = z.object({
  hidden: z.array(z.enum(controlNames)).max(controlNames.length),
  failed: z.array(z.enum(checkNames)).max(checkNames.length),
  surface: z.enum(surfaces).optional(),
  visibility: z.enum(visibilityStates).optional(),
}).strict();
export const deviceInput = z.object({ id, name, mode, set: z.boolean().optional(), diagnostics: diagnostics.optional() }).strict();
export const forgetInput = z.object({ device: name }).strict();
export const setInput = forgetInput.extend({ mode });
const deviceSchema = z.object({ id, name, mode, lastSeen: z.iso.datetime() });
type Device = z.infer<typeof deviceSchema>;
type Stage = 'list_devices' | 'set_mode' | 'observe_device' | 'forget_device';
type Observation = z.infer<typeof diagnostics> & { mode: Mode; observedAt: string };
const rowsSchema = z.array(deviceSchema).max(100);
const maxForgotten = 1000;
const registry = z.union([
  rowsSchema.transform(rows => ({ rows, forgotten: [] as string[] })),
  z.object({ rows: rowsSchema, forgotten: z.array(id).max(maxForgotten) }).strict(),
]);
type Registry = z.output<typeof registry>;

function resolveDevice(rows: Device[], device: string) {
  const key = device.toLowerCase();
  const exact = rows.find(row => row.id === key);
  const matches = exact ? [exact] : rows.filter(row => row.name.toLowerCase() === key);
  if (matches.length === 1) return { device: matches[0] };
  return {
    status: matches.length ? 'ambiguous' as const : 'unknown_device' as const,
    message: matches.length
      ? 'Several devices have that name. List devices and use the device ID.'
      : 'Device not found. List devices for its exact name or ID.',
  };
}
const key = 'devices-v1';
type Failure = 'storage_unavailable' | 'invalid_registry';

export function deviceOperations(
  store: { get(key: string): Promise<unknown>; set(key: string, value: Registry): Promise<void> },
  warn: (stage: Stage, category: Failure) => void,
  now = Date.now,
  warnCheck: (check: Check) => void = () => {},
) {
  let pending: Promise<unknown> = Promise.resolve();
  const lastFailure = new Map<Stage, Failure>();
  const reports = new Map<string, Observation>();
  function storeObservation(input: z.infer<typeof deviceInput>, observedAt: string) {
    if (!input.diagnostics) return;
    const previous = reports.get(input.id);
    const hidden = [...new Set(input.diagnostics.hidden)];
    const failed = [...new Set(input.diagnostics.failed)];
    reports.delete(input.id);
    reports.set(input.id, { ...input.diagnostics, hidden, failed, mode: input.mode, observedAt });
    if (reports.size > 100) reports.delete(reports.keys().next().value!);
    for (const check of failed) {
      if (!['personal_project_pending', 'permission_auto_pending', 'permission_auto_unavailable'].includes(check) && !previous?.failed.includes(check)) warnCheck(check);
    }
  }
  function run<T>(stage: Stage, action: (state: Registry) => Promise<T>): Promise<T> {
    const result = pending.then(async () => {
      let category: Failure = 'storage_unavailable';
      try {
        const saved = await store.get(key);
        const parsed = registry.safeParse(saved === null || saved === undefined ? [] : saved);
        if (!parsed.success) {
          category = 'invalid_registry';
          throw new Error();
        }
        const value = await action(parsed.data);
        lastFailure.delete(stage);
        return value;
      } catch {
        if (lastFailure.get(stage) !== category) {
          lastFailure.set(stage, category);
          warn(stage, category);
        }
        throw new Error('PA Mode could not access the device registry. Check the plugin status in BB.');
      }
    });
    pending = result.catch(() => {});
    return result;
  }

  return {
    list: (includeDiagnostics = false) => run('list_devices', async ({ rows }) => {
      rows.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.id.localeCompare(b.id));
      return includeDiagnostics ? rows.map(device => ({ ...device, diagnostics: reports.get(device.id) ?? null })) : rows;
    }),
    set: (input: z.infer<typeof setInput>) => run('set_mode', async state => {
      const result = resolveDevice(state.rows, input.device);
      if (!result.device) return result;
      const { device } = result;
      if (device.mode !== input.mode) {
        device.mode = input.mode;
        await store.set(key, state);
      }
      return { status: 'saved' as const, device };
    }),
    forget: (input: z.infer<typeof forgetInput>) => run('forget_device', async ({ rows, forgotten }) => {
      const result = resolveDevice(rows, input.device);
      if (!result.device) return result;
      const { device } = result;
      await store.set(key, {
        rows: rows.filter(row => row.id !== device.id),
        forgotten: [...forgotten, device.id].slice(-maxForgotten),
      });
      reports.delete(device.id);
      return { status: 'forgotten' as const, device };
    }),
    observe: (input: z.infer<typeof deviceInput>) => run('observe_device', async ({ rows, forgotten }) => {
      if (forgotten.includes(input.id)) return null;
      const timestamp = now();
      const lastSeen = new Date(timestamp).toISOString();
      const saved = rows.find(row => row.id === input.id);
      if (!saved) {
        // Keep the 100 most recently seen windows and admit new windows.
        const retained = rows.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, 99);
        const device = { id: input.id, name: input.name, mode: input.mode, lastSeen };
        await store.set(key, { rows: [...retained, device], forgotten });
        storeObservation(input, lastSeen);
        return device;
      }
      const nextMode = input.set ? input.mode : saved.mode;
      if (nextMode !== saved.mode || input.name !== saved.name || timestamp - Date.parse(saved.lastSeen) >= 60_000) {
        Object.assign(saved, { mode: nextMode, name: input.name, lastSeen });
        await store.set(key, { rows, forgotten });
      }
      storeObservation(input, lastSeen);
      return saved;
    }),
  };
}
