import type { Command } from '../../core/mutations.ts';
import type { Installation } from './installation.ts';

/** Store a synthetic request in the same form an earlier GTD version accepted it. */
export function storedRequest(installation: Installation, command: Command, target: { source: string; id: string },
  options: { dependency?: string; state?: 'pending' | 'applied' } = {}) {
  installation.host.bb.storage.database().prepare(`INSERT INTO gtd_mutations
    (request_id, caller, command, scope, target, dependency, state)
    VALUES (?, 'inbox-zero', ?, 'gtd-catalog', ?, ?, ?)`)
    .run(command.requestId, JSON.stringify(command), JSON.stringify([target.source, target.id]),
      options.dependency ?? null, options.state ?? 'pending');
}
