// GTD's errors: the codes its doors and logs name, the words each code carries, and the Action a start no longer matches.
export const errorCodes = ['unconfigured', 'source_unavailable', 'incompatible', 'invalid_configuration', 'invalid_source', 'cancelled', 'cursor_expired', 'capacity', 'import_waiting'] as const;
export type ErrorCode = typeof errorCodes[number];
const hints: Record<ErrorCode, string> = {
  unconfigured: 'Choose your vault by name and set the inventory folders in GTD settings. Reload GTD after connecting another Obsidian source.',
  source_unavailable: 'Check the selected source in Obsidian settings. Keep its configuration; no project data was changed.',
  incompatible: 'Update Obsidian to a version supporting Desktop vault inventory, then try again.',
  invalid_configuration: 'Choose an offered vault and use inventory folders relative to it, without parent-directory segments, in GTD settings.',
  invalid_source: 'The backend returned invalid inventory metadata. Check its integration and GTD plugin logs.',
  cancelled: 'The listing was cancelled. Start a new listing when ready.',
  cursor_expired: 'The listing expired or the source/settings/filter changed. Start a new listing without a cursor.',
  capacity: 'Too many listings are open. Finish a listing or wait five minutes before starting another.',
  import_waiting: 'GTD has not yet imported your Projects and Areas from Obsidian and changed nothing in the vault. It tries again shortly and at the next start. Run bb gtd catalog status for the details.',
};
export class GtdError extends Error {
  readonly hint: string;
  constructor(readonly code: ErrorCode, reason?: string) {
    const why = reason ? ` (${reason.replaceAll('_', ' ')})` : '';
    super(`GTD ${code.replaceAll('_', ' ')}${why}.`);
    this.hint = reason ? `${hints[code]} Reason: ${reason}.` : hints[code];
  }
}
/**
 * GTD refused a call because it is shutting down, before doing anything. Its message is a cancellation's, so the doors
 * that answer a cancellation are unchanged; a door that answers in words says that nothing was done.
 */
export class GtdStopping extends GtdError {
  /** `message` keeps the words a door already answered with, where it had its own. */
  constructor(message?: string) {
    super('cancelled');
    if (message) this.message = message;
  }
}
/** Whether a call was refused because GTD is shutting down, before anything was done. */
export const refusedWhileStopping = (error: unknown) => error instanceof GtdStopping;
/** The one wording every door uses when GTD refused a call because it is shutting down: what was not done, and what next. */
export const shuttingDown = (notDone: string, next = 'Try again once GTD is running.') => `GTD is shutting down, so ${notDone}. ${next}`;
export function safeError(error: unknown, signal?: AbortSignal): GtdError {
  return signal?.aborted ? new GtdError('cancelled') : error instanceof GtdError ? error : new GtdError('source_unavailable');
}
/** The Action a thread start was asked for is no longer the one at that line and version. */
export class ActionChangedError extends Error {}
/** Another plugin did not answer within GTD's own time limit for the call; the line naming the call is already written. */
export class TimeLimitReached extends Error {}
