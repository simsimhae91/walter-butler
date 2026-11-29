import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeParse } from './json.js';

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** tmp 파일에 쓰고 rename한다. 중간에 죽어도 반쯤 쓴 파일이 남지 않는다. */
export function atomicWrite(file: string, content: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function readJson<T>(file: string): T | null {
  const text = readText(file);
  if (text === null) return null;
  const parsed = safeParse(text);
  return parsed === undefined ? null : (parsed as T);
}

export function writeJson(file: string, value: unknown): void {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function appendLine(file: string, line: string): void {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${line}\n`);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class LockedError extends Error {
  constructor(public readonly lockFile: string, public readonly pid: number) {
    super(`이미 실행 중입니다 (pid ${pid}, ${lockFile}). 그 pid가 walter가 아니라면(재부팅 뒤 pid 재사용 등) 이 잠금 파일을 지우세요`);
    this.name = 'LockedError';
  }
}

/**
 * 잠금을 원자적으로 잡는다(O_EXCL): 둘이 동시에 들어오지 못한다.
 * 살아 있는 pid가 쥐고 있으면 LockedError, 죽은 pid의 잠금은 회수한다. 해제 함수를 돌려준다.
 */
export function acquireLock(lockFile: string, at: string): () => void {
  ensureDir(path.dirname(lockFile));
  const release = (): void => {
    const mine = readJson<{ pid?: number }>(lockFile);
    if (mine?.pid === process.pid) fs.rmSync(lockFile, { force: true });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at }));
      } finally {
        fs.closeSync(fd);
      }
      return release;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const held = readJson<{ pid?: number }>(lockFile);
    if (held && typeof held.pid === 'number' && isPidAlive(held.pid)) throw new LockedError(lockFile, held.pid);
    if (!held) {
      // 방금 만들어져 아직 내용이 안 쓰인 잠금일 수 있다: 갓 만든 파일이면 남의 것으로 본다
      const age = Date.now() - (fs.statSync(lockFile, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (age < 2000) throw new LockedError(lockFile, 0);
    }
    fs.rmSync(lockFile, { force: true }); // 죽은 pid(또는 깨진 파일)의 잠금은 회수하고 한 번 더 잡아 본다
  }
  throw new LockedError(lockFile, 0);
}

export function realpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}
