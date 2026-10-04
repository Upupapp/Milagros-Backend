/** Time source. Injected everywhere so expiry/appeal windows can be tested (and time-travelled via /dev/clock later). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock the dev time-travel route can move (POST /dev/clock). */
export interface AdjustableClock extends Clock {
  set(to: Date | string): void;
  advance(ms: number): void;
  reset(): void;
  /** ms between this clock and the real time. */
  offset(): number;
}

/** Real time plus an offset: the default clock in dev, so /dev/clock can time-travel without a restart. */
export class OffsetClock implements AdjustableClock {
  private off = 0;
  constructor(private readonly base: Clock = systemClock) {}
  now(): Date {
    return new Date(this.base.now().getTime() + this.off);
  }
  set(to: Date | string): void {
    this.off = new Date(to).getTime() - this.base.now().getTime();
  }
  advance(ms: number): void {
    this.off += ms;
  }
  reset(): void {
    this.off = 0;
  }
  offset(): number {
    return this.off;
  }
}

export function isAdjustable(c: Clock): c is AdjustableClock {
  return typeof (c as Partial<AdjustableClock>).advance === 'function' && typeof (c as Partial<AdjustableClock>).set === 'function';
}

/** A clock tests (and the dev time-travel route) can set and advance. */
export class ManualClock implements AdjustableClock {
  private t: number;
  private readonly start: number;
  constructor(start: Date | string = '2026-10-04T01:00:00.000Z') {
    this.t = new Date(start).getTime();
    this.start = this.t;
  }
  reset(): void {
    this.t = this.start;
  }
  offset(): number {
    return this.t - this.start;
  }
  now(): Date {
    return new Date(this.t);
  }
  set(to: Date | string): void {
    this.t = new Date(to).getTime();
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

/** The LGU's local calendar year (Asia/Manila, UTC+8, no DST). Reference numbers use it. */
export function manilaYear(d: Date): number {
  return new Date(d.getTime() + 8 * 3600_000).getUTCFullYear();
}
