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
    super(`이미 실행 중입니다 (pid ${pid}, ${lockFile})`);
    this.name = 'LockedError';
  }
}

/** 살아 있는 pid가 쥔 잠금이면 LockedError. 죽은 pid의 잠금은 회수한다. 해제 함수를 돌려준다. */
export function acquireLock(lockFile: string, at: string): () => void {
  const held = readJson<{ pid?: number }>(lockFile);
  if (held && typeof held.pid === 'number' && isPidAlive(held.pid)) throw new LockedError(lockFile, held.pid);
  atomicWrite(lockFile, JSON.stringify({ pid: process.pid, at }));
  return () => {
    const mine = readJson<{ pid?: number }>(lockFile);
    if (mine?.pid === process.pid) fs.rmSync(lockFile, { force: true });
  };
}

export function realpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}
