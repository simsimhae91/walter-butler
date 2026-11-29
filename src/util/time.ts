export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export class RealClock implements Clock {
  now(): Date {
    return new Date();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

interface Timer { at: number; seq: number; resolve: () => void }

/**
 * 가상 시계. sleep은 실제로 기다리지 않는다.
 * auto=true면 마이크로태스크가 다 빠진 뒤 가장 이른 타이머로 시간을 건너뛴다.
 * (엔진 poll과 mock 수행원의 sleep이 같은 시계를 쓰면 순서가 결정론적이다.)
 */
export class FakeClock implements Clock {
  private t: number;
  private timers: Timer[] = [];
  private seq = 0;
  private pumping = false;

  constructor(start: string | number = '2026-11-29T08:00:00.000Z', private readonly auto = true) {
    this.t = typeof start === 'number' ? start : Date.parse(start);
  }

  now(): Date {
    return new Date(this.t);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.push({ at: this.t + Math.max(0, ms), seq: this.seq++, resolve });
      if (this.auto) this.schedulePump();
    });
  }

  /** 수동 전진: 그 사이에 걸린 타이머를 시간 순서대로 깨운다. */
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const next = this.earliest();
      if (!next || next.at > target) break;
      this.fire(next);
    }
    this.t = target;
  }

  pending(): number {
    return this.timers.length;
  }

  private earliest(): Timer | undefined {
    let best: Timer | undefined;
    for (const timer of this.timers) {
      if (!best || timer.at < best.at || (timer.at === best.at && timer.seq < best.seq)) best = timer;
    }
    return best;
  }

  private fire(timer: Timer): void {
    this.timers = this.timers.filter((x) => x !== timer);
    this.t = Math.max(this.t, timer.at);
    timer.resolve();
  }

  private schedulePump(): void {
    if (this.pumping) return;
    this.pumping = true;
    setImmediate(() => {
      this.pumping = false;
      const next = this.earliest();
      if (!next) return;
      this.fire(next);
      if (this.timers.length > 0) this.schedulePump();
    });
  }
}

export function iso(date: Date): string {
  return date.toISOString();
}

/** 12분 → '00:12', 75분 → '01:15' */
export function hhmm(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}
