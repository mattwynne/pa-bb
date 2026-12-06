export const desktopPartialReasons = ['entry_limit', 'directory_mismatch', 'directory_listing_failed', 'note_read_failed', 'visible_changed'] as const;
type PartialReason = typeof desktopPartialReasons[number] | 'guarded_scan' | 'roots_partial' | 'root_unavailable'
  | 'root_outside_vault' | 'children_partial' | 'hidden_entry' | 'time_limit';
type Phase = 'local_access' | 'inventory' | 'desktop_queue' | 'desktop_start';

export class InventoryTrace {
  path: 'desktop' | 'guarded_scan' | 'undetermined' = 'undetermined';
  readonly reasons = new Set<PartialReason>();
  private readonly started = performance.now();
  private phase?: Phase;
  private phaseStarted = this.started;
  private readonly times = new Map<Phase, number>();
  private sourceStarted?: number;
  private sourceMs?: number;
  private sourceFailed = false;

  constructor(private correlationId?: string) {}

  enter(phase?: Phase) {
    const now = performance.now();
    if (this.phase) this.times.set(this.phase, (this.times.get(this.phase) ?? 0) + now - this.phaseStarted);
    this.phase = phase;
    this.phaseStarted = now;
  }

  async sourceAccess<T>(read: () => Promise<T>) {
    const started = this.sourceStarted = performance.now();
    try { return await read(); }
    catch (error) { this.sourceFailed = true; throw error; }
    finally { this.sourceMs = performance.now() - started; }
  }

  summary(outcome: 'complete' | 'partial' | 'failed' | 'cancelled', reason?: string) {
    const elapsed = performance.now() - this.started;
    if ((outcome === 'complete' || outcome === 'cancelled') && elapsed < 500) return;
    const failedPhase = this.sourceFailed ? 'local_access' : this.phase ?? 'local_access';
    this.enter();
    const source = this.sourceMs ?? (this.sourceStarted === undefined ? undefined : performance.now() - this.sourceStarted);
    const timings = [...this.times].map(([phase, ms]) => ` ${phase}_ms=${Math.round(ms)}`).join('');
    return `Obsidian vault_inventory outcome=${outcome === 'complete' ? 'slow' : outcome} path=${this.path} elapsed_ms=${Math.round(elapsed)}`
      + (source === undefined ? '' : ` source_access_ms=${Math.round(source)}`)
      + timings
      + (reason ? ` phase=${failedPhase} reason=${reason}` : '')
      + (outcome === 'partial' ? ` reasons=${[...this.reasons].join(',') || 'unknown'}` : '')
      + (this.correlationId ? ` correlation_id=${this.correlationId}` : '');
  }
}
