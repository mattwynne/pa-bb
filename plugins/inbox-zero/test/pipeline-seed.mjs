import { pipelineMigration } from '../pipelines.ts';

export function seed009(db, state, selected = true) {
  db.exec(pipelineMigration);
  const { id, mailbox: { accountId, mailboxId } } = state.session;
  const stored = { ...state, session: { ...state.session, version: 7, topicPipeline: true } };
  db.prepare('INSERT INTO iz_pipelines VALUES (?, ?, ?, ?)').run(id, accountId, mailboxId, JSON.stringify(stored));
  if (selected) db.prepare('INSERT INTO iz_pipeline_selection VALUES (1, ?)').run(id);
}
