export const modes = ['simple', 'builder'] as const;
export type Mode = typeof modes[number];

export function isMode(value: unknown): value is Mode {
  return value === 'simple' || value === 'builder';
}

export const deviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const storageKey = 'pa-mode.device.v1';
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Preference = { id: string; mode: Mode };

export function openPreference(storage: StorageAccess | undefined, generateId: () => string) {
  let initial: Preference | undefined;
  try {
    const raw = JSON.parse(storage?.getItem(storageKey) ?? 'null');
    if (typeof raw?.id === 'string' && deviceIdPattern.test(raw.id) && isMode(raw.mode)) {
      initial = { id: raw.id, mode: raw.mode };
    }
  } catch {
    // Storage may be blocked or contain an older, unreadable value.
  }
  const preference = initial ?? { id: generateId(), mode: 'simple' as const };
  const save = (mode: Mode) => {
    preference.mode = mode;
    try { storage?.setItem(storageKey, JSON.stringify(preference)); } catch { /* Keep the in-memory choice. */ }
  };
  save(preference.mode);
  return { get: () => preference.mode, id: preference.id, save };
}

export function deviceLabel(agent: string) {
  const browser = /Edg(?:e|A|iOS)?\//.test(agent) ? 'Edge'
    : /Firefox|FxiOS/.test(agent) ? 'Firefox'
    : /Chrome|CriOS/.test(agent) ? 'Chrome'
    : /Safari/.test(agent) ? 'Safari' : 'BB';
  const os = /iPad|iPhone/.test(agent) || (/Macintosh/.test(agent) && /Mobile/.test(agent)) ? 'iOS'
    : /Android/.test(agent) ? 'Android'
    : /Windows/.test(agent) ? 'Windows'
    : /Macintosh|Mac OS/.test(agent) ? 'Mac'
    : /CrOS/.test(agent) ? 'ChromeOS'
    : /Linux/.test(agent) ? 'Linux' : 'Unknown OS';
  return `${os} · ${browser}`;
}
