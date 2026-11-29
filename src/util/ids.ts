import { randomBytes } from 'node:crypto';

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

export function rand4(): string {
  return randomBytes(2).toString('hex');
}

/** g-YYYYMMDD-HHMM-xxxx (시각 + 랜덤 4자). 엔진만 부른다. */
export function newGoalId(now: Date, rand: string = rand4()): string {
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `g-${day}-${pad(now.getHours())}${pad(now.getMinutes())}-${rand}`;
}

/** FNV-1a 32비트 → 8자리 hex. 순수 함수라 리듀서가 써도 된다. */
export function hash8(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 실행 id는 리듀서가 (seq, 마일스톤, 사유)에서 정한다. 재생해도 같은 값이 나온다. */
export function runIdFor(seq: number, milestoneId: string, reason: string): string {
  return `r${pad(seq, 4)}-${milestoneId}-${reason}`;
}

/** 질문 id 'q-<8자>'도 같은 이유로 결정론적이다. */
export function questionIdFor(goalId: string, seq: number, index: number): string {
  return `q-${hash8(`${goalId}:${seq}:${index}`)}`;
}
