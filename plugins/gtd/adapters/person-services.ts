import { createHash } from 'node:crypto';

/** The settings a photo candidate was offered under, as one key: a candidate is not saved once they change. */
export const photoSettingsKey = (config: { vaultId: string; gravatarEnabled?: boolean; braveImageKey?: string }) =>
  createHash('sha256').update(JSON.stringify([config.vaultId, config.gravatarEnabled, config.braveImageKey])).digest('hex');
