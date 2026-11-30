export const QUIET_WINDOW_MS = 60_000;
export const MAX_BURST_MS = 10 * 60_000;
export const PERIODIC_SCAN_MS = 5 * 60_000;

export interface MonotonicClock {
  now(): number;
}

export class QuietWindow {
  private burst?: { firstChange: number; lastChange: number };
  private scanDue?: number;
  private startup = false;
  private started = false;
  private running?: Promise<void>;

  constructor(
    private readonly clock: MonotonicClock,
    private readonly capture: () => Promise<void>,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.startup = true;
    this.scanDue = this.clock.now();
  }

  changed(): void {
    const now = this.clock.now();
    this.burst = { firstChange: this.burst?.firstChange ?? now, lastChange: now };
  }

  get nextDueAt(): number | undefined {
    if (this.startup || !this.burst) return this.scanDue;
    return Math.min(this.burst.lastChange + QUIET_WINDOW_MS, this.burst.firstChange + MAX_BURST_MS);
  }

  async runDue(): Promise<void> {
    if (this.running) return this.running;
    const due = this.nextDueAt;
    if (due === undefined || this.clock.now() < due) return;
    this.burst = undefined;
    this.startup = false;
    this.scanDue = undefined;
    const running = Promise.resolve().then(this.capture);
    this.running = running;
    try {
      await running;
    } finally {
      this.running = undefined;
      if (this.started) this.scanDue = this.clock.now() + PERIODIC_SCAN_MS;
    }
  }
}
