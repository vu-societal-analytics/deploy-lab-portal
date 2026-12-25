// Rate limits for requests with an API key: per person and per service, so a second key gives no extra requests.
// The current minute is counted in memory (a restart starts it over), the day in the database.
import { dayOf, type Db, type Id } from './db.js';
import type { Limits } from './settings.js';

export type LimitResult = {
  allowed: boolean;
  /** The limit that is closest: per minute, or per day when less is left of that */
  limit: number;
  remaining: number;
  /** Seconds until that limit starts over */
  reset: number;
  period: 'minute' | 'day';
};

export function secondsUntilMidnight(at: Date): number {
  return Math.max(1, Math.ceil((new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime() - at.getTime()) / 1000));
}

export class RateLimiter {
  private minutes = new Map<string, { start: number; count: number }>();
  private cleanedAt = 0;

  constructor(private db: Db, private clock: () => number = Date.now) {}

  /** Counts a request, unless it is over a limit */
  take(id: Id, service: string, limits: Limits): LimitResult {
    const t = this.clock();
    this.clean(t);
    const key = JSON.stringify([id.iss, id.sub, service]);
    let minute = this.minutes.get(key);
    if (!minute || t - minute.start >= 60_000) this.minutes.set(key, (minute = { start: t, count: 0 }));
    const day = dayOf(Math.floor(t / 1000));
    const today = this.db.usageOn(id, day).find((u) => u.service === service)?.requests ?? 0;

    const left = { minute: limits.perMinute - minute.count, day: limits.perDay - today };
    const allowed = left.minute > 0 && left.day > 0;
    this.db.countRequest(id, service, day, !allowed);
    if (allowed) {
      minute.count++;
      left.minute--;
      left.day--;
    }
    const period = left.day <= 0 || left.day < left.minute ? 'day' : 'minute';
    return {
      allowed,
      period,
      limit: period === 'day' ? limits.perDay : limits.perMinute,
      remaining: Math.max(0, left[period]),
      reset: period === 'day' ? secondsUntilMidnight(new Date(t)) : Math.max(1, Math.ceil((minute.start + 60_000 - t) / 1000)),
    };
  }

  private clean(t: number) {
    if (t - this.cleanedAt < 60_000) return;
    this.cleanedAt = t;
    for (const [key, m] of this.minutes) if (t - m.start >= 60_000) this.minutes.delete(key);
  }
}
