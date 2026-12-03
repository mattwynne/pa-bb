import { emptyReview, sqliteReviewStore } from '../../review-state.ts';
import { reviewService } from '../../review.ts';
import { DatabaseSync } from 'node:sqlite';

export const accountId = 'u10203040';
export const folder = 'Paperwork';
export const bulletin = { id: 'Mbulletin', subject: 'School bulletin', receivedAt: '2026-11-01T12:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/Tschool.Mbulletin?u=10203040', text: 'Bring the consent form Friday. The concert is next week.' };
export const correction = { id: 'Mcorrection', subject: 'Consent form due Thursday', receivedAt: '2026-11-02T12:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/Tschool.Mcorrection?u=10203040', text: 'Correction: the consent form is due Thursday.' };
export const action = 'Return the consent form by Thursday';
export const consentForm = { summary: 'The teacher corrected the deadline', action, sourceIds: [bulletin.id, correction.id] };
export const concert = { summary: 'The school announced a concert', sourceIds: [bulletin.id] };
export const target = { kind: 'area', source: 'synthetic', id: 'Areas/School.md' };

export function fixture({ durable = false } = {}) {
  let snapshot = emptyReview();
  const database = durable ? new DatabaseSync(':memory:') : undefined;
  const store = database ? sqliteReviewStore({ database: () => database,
    migrate: (db, sql) => sql.forEach(statement => db.exec(statement)) }) : {
    read: () => structuredClone(snapshot),
    save: next => { snapshot = structuredClone(next); },
  };
  const mail = new Map([bulletin, correction].map(message => [message.id, [folder, 'Schools']]));
  const archives = [], captures = new Map(), threads = new Map();
  let archiveDispatches = 0, captureDispatches = 0, investigations = 0;
  const options = { findings: [consentForm, concert], version: 'a'.repeat(64) };
  const primary = emailId => ({ accountId, emailId, mailboxIds: mail.get(emailId), version: options.version, identity: 'c'.repeat(64) });
  const ports = {
    async queue(scope) {
      if (scope.mailboxId !== folder) throw new Error('Unexpected test mailbox');
      const ids = [...mail].filter(([, boxes]) => boxes.includes(folder)).map(([id]) => id);
      return scope.order === 'oldest' ? ids : ids.reverse();
    },
    evidence: async (_, emailId) => ({ ...primary(emailId), messages: [bulletin, correction] }),
    readOriginal: async (_, emailId) => ({ ...primary(emailId), original: [bulletin, correction].find(mail => mail.id === emailId) }),
    readSource: async (_, emailId) => primary(emailId),
    investigate: async () => { investigations++; return options.findings; },
    async thread(id, spawn) {
      if (spawn) threads.set(id, 'thr_' + (threads.size + 1));
      return threads.get(id);
    },
    async capture(effect, id, reconcile) {
      if (reconcile) return options.captureResponseLost && !options.restarted ? 'uncertain' : captures.has(id) ? 'confirmed' : 'retryable';
      captureDispatches++;
      captures.set(id, effect);
      if (options.captureResponseLost) throw new Error('synthetic-private-provider-content');
      return 'confirmed';
    },
    async captureEvidence(_effect, id) {
      return { noteVersion: options.noteVersion ?? 'f'.repeat(64), receipt: null,
        actionPresent: captures.has(id) && !options.actionRemoved };
    },
    async archive(plan, _operationId, reconcile) {
      if (reconcile) return archives.includes(plan.emailId) && !mail.get(plan.emailId).includes(folder) ? 'confirmed' : 'uncertain';
      archiveDispatches++;
      if (options.archiveRetry) { options.archiveRetry = false; return 'retryable'; }
      const current = mail.get(plan.emailId);
      if (!current.includes(folder)) return 'skipped';
      if (plan.version !== options.version) return 'changed';
      mail.set(plan.emailId, current.filter(id => id !== folder));
      archives.push(plan.emailId);
      if (options.archiveResponseLost) throw new Error('synthetic-private-provider-content');
      return 'confirmed';
    },
    standing: async input => ({ ...primary(input.emailId), expectedMailboxIds: [folder] }),
    diagnose() {},
  };
  return { restart: () => reviewService(store, ports), store, ports, archives, captures, mail, threads, options,
    get investigations() { return investigations; }, get captureDispatches() { return captureDispatches; }, get archiveDispatches() { return archiveDispatches; },
    close: () => database?.close() };
}
