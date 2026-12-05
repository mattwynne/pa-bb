import { z } from 'zod';
import { mailId } from './deck-contract.ts';

export const pageSize = 25;
export const membership = z.object({ emailId: mailId, conversationId: mailId, subject: z.string().max(400) });
export const conversation = z.object({ rows: z.array(membership) });
export const page = z.discriminatedUnion('status', [
  z.object({ status: z.literal('changed') }),
  z.object({ status: z.literal('page'), state: z.string().min(1).max(4096), total: z.number().int().nonnegative(),
    rows: z.array(membership).max(pageSize) }),
]);
export const reviewMetadata = z.object({ rows: z.array(membership.omit({ subject: true }).extend({
  inFolder: z.boolean(),
  skim: z.object({ subject: membership.shape.subject, sender: z.email().nullable(),
    receivedAt: z.iso.datetime({ offset: true }), preview: z.string().max(256) }).optional(),
})).max(pageSize) });

export type Membership = z.infer<typeof membership>;
export type Candidate = Membership & NonNullable<z.infer<typeof reviewMetadata>['rows'][number]['skim']>;
export type Discovery = {
  before: string;
  total: number | null;
  inventory?: { state: string; total: number; rows: Membership[] };
  loadingError?: true;
  skimOffset: number;
  skim: Candidate[];
  skimIncomplete?: true;
  // Absent in existing decks. Append-only slots survive a changed Fastmail query and archive receipts.
  slots?: string[];
};

const common = new Set(('about after again also please thanks thank updated update email message ' +
  'hello reply forwarded fwd this that these those there here regards have will would could should ' +
  'confirmation confirm request follow regarding subject with from your their they were sent sender').split(' '));
const words = (text: string) => new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{3,}/gu) ?? [])
  .filter(word => !common.has(word)));
const reference = (word: string) => /\p{N}/u.test(word) && /\p{L}/u.test(word);

export function relatedCandidates(skim: Candidate[], conversationId: string, subject: string, excerpt: string, sender?: string) {
  const subjectWords = words(subject);
  const allWords = words(subject + ' ' + excerpt);
  const refs = [...allWords].filter(reference);
  const scored = skim.flatMap(candidate => {
    if (candidate.conversationId === conversationId) return [];
    const title = words(candidate.subject);
    const terms = words(candidate.subject + ' ' + candidate.preview);
    const sameRef = refs.some(ref => terms.has(ref));
    const differentRef = refs.length && [...title].some(reference) && !sameRef;
    if (differentRef) return [];
    const sharedTitle = [...subjectWords].filter(word => title.has(word)).length;
    const sharedTerms = [...allWords].filter(word => terms.has(word)).length;
    if (!sameRef && sharedTitle < 2 && !(sharedTitle && sharedTerms >= 4)) return [];
    const sameSender = sender && candidate.sender?.toLowerCase() === sender.toLowerCase();
    return [{ candidate, score: Number(sameRef) * 20 + sharedTitle * 4 + Math.min(sharedTerms, 6) + Number(Boolean(sameSender)) }];
  }).sort((a, b) => b.score - a.score || Date.parse(b.candidate.receivedAt) - Date.parse(a.candidate.receivedAt));
  const selected = new Map<string, Candidate>();
  for (const { candidate } of scored) {
    if (!selected.has(candidate.conversationId)) selected.set(candidate.conversationId, candidate);
    if (selected.size === 3) break;
  }
  return [...selected.values()];
}
