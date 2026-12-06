export type Failure =
  | 'access_missing' | 'selection_unverified' | 'mismatch' | 'missing' | 'malformed'
  | 'too_large' | 'unavailable' | 'cancelled' | 'busy' | 'unsupported_storage'
  | 'fidelity_unavailable' | 'renderer_unavailable' | 'render_failed' | 'readback_failed'
  | 'save_failed' | 'cleanup_failed';

export class ExportError extends Error {
  readonly status: Failure;
  constructor(status: Failure) { super(status); this.status = status; }
}

export const MAX_MIME_BYTES = 4 * 1024 * 1024;
export const MAX_PDF_BYTES = 12 * 1024 * 1024;
export const MAX_PAGES = 60;
