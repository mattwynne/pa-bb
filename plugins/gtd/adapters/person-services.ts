import { createHash } from 'node:crypto';
import type { ResearchBio } from '../core/person-bio.ts';
import { publicReferences, safeCitation } from '../core/person-profile.ts';
import { bioResearch } from '../person-contract.ts';

/** The settings a photo candidate was offered under, as one key: a candidate is not saved once they change. */
export const photoSettingsKey = (config: { vaultId: string; gravatarEnabled?: boolean; braveImageKey?: string }) =>
  createHash('sha256').update(JSON.stringify([config.vaultId, config.gravatarEnabled, config.braveImageKey])).digest('hex');

/** Bio research, its answer checked against the contract; throws when the answer does not match. */
export const bioResearcher = (research: ResearchBio): ResearchBio => async (seed, signal) => bioResearch.parse(await research(seed, signal));

/** The links in a note that may be sent to research: public pages only, without query strings, at most four. */
export const publicLinks = (references: string[]) => publicReferences(references);

/** Whether a draft may cite this page: a public page, without a query string, that the contract accepts. */
export const citable = (url: string) => Boolean(safeCitation(url));
