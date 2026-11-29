import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterProbe } from '../types.js';
import { ensureDir } from './fsx.js';
import { splitNdjson } from './json.js';

export interface CaptureResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: string | null;   // 실행 자체가 안 됐을 때(ENOENT 등)
  timedOut: boolean;
}

export interface CaptureOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * 자식이 끝난 뒤 출력 파이프가 닫히기를 기다리는 시간.
 * 자식이 남긴 손자 프로세스가 파이프를 쥐고 있으면 'close'가 영영 오지 않으므로, 이만큼만 기다리고 끝난 것으로 본다.
 */
const DRAIN_MS = 1000;

/** 짧은 명령을 끝까지 돌려 출력을 모은다. 던지지 않는다. */
export function capture(bin: string, args: string[], opts: CaptureOptions = {}): Promise<CaptureResult> {
  return new Promise((resolve) => {
    const max = opts.maxBytes ?? 4 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    const finish = (result: CaptureResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      resolve({ code: null, signal: null, stdout, stderr, error: (err as Error).message, timedOut });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid, 'SIGKILL');
    }, opts.timeoutMs ?? 30000);
    child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < max) stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < max) stderr += chunk.toString('utf8'); });
    child.on('error', (err) => finish({ code: null, signal: null, stdout, stderr, error: err.message, timedOut }));
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr, error: null, timedOut }));
    child.on('exit', (code, signal) => {
      setTimeout(() => finish({ code, signal, stdout, stderr, error: null, timedOut }), DRAIN_MS);
    });
  });
}

export function captureSync(bin: string, args: string[], opts: CaptureOptions = {}): CaptureResult {
  const out = spawnSync(bin, args, {
    cwd: opts.cwd, env: opts.env ?? process.env, encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30000, maxBuffer: opts.maxBytes ?? 16 * 1024 * 1024,
  });
  return {
    code: out.status, signal: out.signal, stdout: out.stdout ?? '', stderr: out.stderr ?? '',
    error: out.error ? out.error.message : null,
    timedOut: (out.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  };
}

/** PATH에서 실행 파일을 찾는다. 경로가 들어오면 그 파일을 확인한다. */
export function findOnPath(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const isExec = (file: string): boolean => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes(path.sep)) return isExec(bin) ? path.resolve(bin) : null;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && isExec(path.join(dir, bin))) return path.join(dir, bin);
  }
  return null;
}

/** `<bin> --version`으로 설치 여부·버전을 본다. 없으면 available=false. */
export async function probeBin(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<AdapterProbe & { path: string | null }> {
  const found = findOnPath(bin, env);
  if (!found) return { available: false, version: null, detail: `ENOENT: 실행 파일 '${bin}'을 찾지 못함`, path: null };
  const out = await capture(found, ['--version'], { env, timeoutMs: 15000 });
  if (out.error || out.code !== 0) {
    const why = out.error ?? (out.timedOut ? '시간 초과' : `종료 코드 ${out.code}: ${out.stderr.trim().split('\n').pop() ?? ''}`);
    return { available: false, version: null, detail: `'${bin} --version' 실패 — ${why}`, path: found };
  }
  const line = out.stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? '';
  return { available: true, version: line || null, detail: found, path: found };
}

/**
 * 부모 Claude Code 세션이 자식에게 물려주는, "그 세션에만 속한" 변수들.
 * walter를 Claude Code 세션 안(에이전트의 셸, Orca 등)에서 실행하면 이 변수들이 수행원·집사 CLI까지 내려가,
 * 자식이 부모 세션의 플러그인 훅과 메시징 소켓에 묶인다(실측: 호출마다 2초~210초로 들쭉날쭉).
 * 주인의 설정 폴더(CLAUDE_CONFIG_DIR)나 API 주소 같은 "주인 환경"은 건드리지 않는다.
 */
export const PARENT_SESSION_ENV: readonly string[] = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID', 'CLAUDE_CODE_PLUGIN_DIRS',
];

/** walter가 띄우는 CLI는 새 세션이어야 한다: 부모 세션 표식을 뺀 환경을 돌려준다. */
export function freshSessionEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of PARENT_SESSION_ENV) delete clean[key];
  return clean;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 프로세스 그룹 전체에 신호를 보낸다(detached로 띄운 자식 전용). */
export function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** SIGTERM → 유예 → SIGKILL. 끝났으면 true. */
export async function terminate(pid: number, graceMs: number, signals: string[] = []): Promise<boolean> {
  if (!isAlive(pid)) return true;
  killGroup(pid, 'SIGTERM');
  signals.push('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  killGroup(pid, 'SIGKILL');
  signals.push('SIGKILL');
  for (let i = 0; i < 80 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  return !isAlive(pid);
}

export interface SpawnLoggedOptions {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdoutPath: string;       // 원문을 그대로 덧붙인다(tee)
  stderrPath: string;
  onLine: (line: string) => void;
  onErrLine?: (line: string) => void;
}

export interface Spawned {
  pid: number;
  signals: string[];
  exited: Promise<{ code: number | null; signal: string | null }>;
  hasExited(): boolean;
  /** SIGTERM → graceMs 유예 → SIGKILL (프로세스 그룹까지). */
  kill(graceMs: number): Promise<void>;
}

/** 자식 프로세스를 그룹 리더로 띄우고 stdout/stderr를 파일에 남기며 줄 단위로 넘겨준다. 실행 실패는 reject. */
export function spawnLogged(opts: SpawnLoggedOptions): Promise<Spawned> {
  ensureDir(path.dirname(opts.stdoutPath));
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(opts.bin, opts.args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      reject(err as Error);
      return;
    }
    let exitedFlag = false;
    let outRest = '';
    let errRest = '';
    const signals: string[] = [];
    const exited = new Promise<{ code: number | null; signal: string | null }>((done) => {
      let drain: NodeJS.Timeout | undefined;
      const settle = (code: number | null, signal: string | null): void => {
        if (exitedFlag) return;
        exitedFlag = true;
        if (drain) clearTimeout(drain);
        if (outRest.trim()) opts.onLine(outRest);
        if (errRest.trim()) opts.onErrLine?.(errRest);
        done({ code, signal });
      };
      child.on('close', (code, signal) => settle(code, signal));
      child.on('exit', (code, signal) => {
        // 보통은 곧바로 'close'가 온다. 손자 프로세스가 파이프를 쥐고 있어 오지 않으면,
        // 같은 그룹에 남은 것을 끝내고 파이프를 끊은 뒤 종료로 처리한다(끝없이 기다리지 않는다).
        drain = setTimeout(() => {
          if (child.pid) killGroup(child.pid, 'SIGTERM');
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(code, signal);
        }, DRAIN_MS);
      });
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      fs.appendFileSync(opts.stdoutPath, chunk);
      const split = splitNdjson(outRest + chunk.toString('utf8'));
      outRest = split.rest;
      for (const line of split.lines) opts.onLine(line);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      fs.appendFileSync(opts.stderrPath, chunk);
      const split = splitNdjson(errRest + chunk.toString('utf8'));
      errRest = split.rest;
      for (const line of split.lines) opts.onErrLine?.(line);
    });
    child.once('error', (err) => {
      if (!child.pid) reject(err);
    });
    child.once('spawn', () => {
      const pid = child.pid as number;
      resolve({
        pid,
        signals,
        exited,
        hasExited: () => exitedFlag,
        kill: async (graceMs: number) => {
          if (exitedFlag) return;
          killGroup(pid, 'SIGTERM');
          signals.push('SIGTERM');
          let timer: NodeJS.Timeout | undefined;
          const grace = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), graceMs); });
          const first = await Promise.race([exited.then(() => 'exited' as const), grace]);
          if (timer) clearTimeout(timer);
          if (first === 'timeout' && !exitedFlag) {
            killGroup(pid, 'SIGKILL');
            signals.push('SIGKILL');
          }
          await exited;
        },
      });
    });
  });
}
