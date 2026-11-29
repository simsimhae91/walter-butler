import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorkerEvent, WorkerHandle, WorkerId, WorkerOrder, WorkerResult } from '../types.js';
import { commitsSince, filesChangedSince, headCommit, isRepoRoot } from '../util/diff.js';
import { ensureDir, writeJson } from '../util/fsx.js';
import { spawnLogged, type Spawned } from '../util/proc.js';
import { renderWorkerEvent } from './types.js';

export interface ParsedLine {
  events: WorkerEvent[];
  sessionId?: string | null;
  finalMessage?: string;
  denials?: string[];        // 권한에 막힌 도구 호출. 최종 결과 줄이 주는 목록이 있으면 그것이 정본이다
}

export interface CliWorkerSpec {
  worker: WorkerId;
  bin: string;
  order: WorkerOrder;
  env: NodeJS.ProcessEnv;
  progressMs: number;
  graceMs: number;
  firstArgs: string[];
  /** STEER는 프로세스를 끝내고 이 argv로 다시 띄운다. */
  steerArgs(ctx: { message: string; sessionId: string | null; logTail: string }): string[];
  parseLine(line: string, at: string): ParsedLine;
  /** sz 전용: 프로세스 출력 말고 더 관찰할 것(.sz/). */
  observe?: () => { texts: string[]; newLines: number };
  observeMs?: number;
}

const clip = (text: string, max = 4000): string => (text.length > max ? `${text.slice(0, max)}…[잘림 ${text.length - max}자]` : text);
export const clipText = clip;

/**
 * 도구 출력용: 앞 1/4과 끝 3/4을 남기고 가운데를 줄인다.
 * 검증 명령의 요약(tests / pass / fail)은 출력의 끝에 있다. 앞만 남기면 문지기가 인용할 줄이 기록에서 사라진다.
 */
export function clipEnds(text: string, max = 4000): string {
  if (text.length <= max + 64) return text;   // 줄인 표시가 줄인 양보다 길어지는 경우는 그대로 둔다
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)}\n…[가운데 ${text.length - max}자 생략]…\n${text.slice(text.length - (max - head))}`;
}

/** 내용 없이 "살아 있다"만 알리는 표식 줄: `[thinking]`, `[writing]`. */
export const isMarker = (text: string): boolean => /^\[[a-z]+\]$/.test(text);

/** walter가 붙인 표시로 시작하는 줄. 수행원이 직접 쓴 글이 아니다(수행원이 대괄호로 시작해 쓴 `[1/3] …` 같은 글은 수행원의 글이다). */
const isTagged = (text: string): boolean => /^\[(thinking|writing|running|task|hook|rate-limit|result|stderr|walter|stream|\.sz(\/log)?)\]/.test(text);

/**
 * 자식 프로세스 하나(STEER로 다시 띄우면 여러 구간)를 수행원 핸들로 감싼다.
 * - stdout/stderr 원문은 runDir에 남긴다(stdout.jsonl, stderr.log).
 * - 진행은 git(HEAD·status)과 로그 줄로 잰다.
 * - 중단은 SIGTERM → 유예 → SIGKILL, 프로세스 그룹까지. git은 건드리지 않는다.
 */
export class CliWorkerHandle implements WorkerHandle {
  readonly runId: string;
  readonly worker: WorkerId;
  readonly signals: string[] = [];
  pid: number | null = null;
  sessionId: string | null = null;

  private readonly log: WorkerEvent[] = [];
  private proc: Spawned | null = null;
  private pendingRestart: string[] | null = null;
  private relaunched: (() => void) | null = null;
  private relaunchError: Error | null = null;
  private denials: string[] = [];
  private stopping = false;
  private aborted = false;
  private finished = false;
  private finalMessage = '';
  private lastText = '';
  private readonly markerAt = new Map<string, number>();
  private lastProgress = '';
  private readonly base: string | null;
  private readonly isGit: boolean;
  private readonly startedAt = Date.now();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly done: Promise<WorkerResult>;
  private settle!: (result: WorkerResult) => void;

  private constructor(private readonly spec: CliWorkerSpec) {
    this.runId = spec.order.runId;
    this.worker = spec.worker;
    this.isGit = isRepoRoot(spec.order.workdir);
    this.base = this.isGit ? headCommit(spec.order.workdir) : null;
    this.done = new Promise((resolve) => { this.settle = resolve; });
    ensureDir(spec.order.runDir);
  }

  static async start(spec: CliWorkerSpec): Promise<CliWorkerHandle> {
    const handle = new CliWorkerHandle(spec);
    await handle.launch(spec.firstArgs);
    handle.timers.push(setInterval(() => handle.measure(), spec.progressMs));
    if (spec.observe) handle.timers.push(setInterval(() => handle.observe(), spec.observeMs ?? 10000));
    for (const timer of handle.timers) timer.unref();
    return handle;
  }

  events(cursor: number): WorkerEvent[] {
    return this.log.slice(cursor);
  }

  waitDone(): Promise<WorkerResult> {
    return this.done;
  }

  async steer(message: string): Promise<void> {
    const proc = this.proc;
    if (this.finished || this.stopping || !proc) {
      this.push({ kind: 'text', at: this.at(), text: `[walter] 지시를 전달하지 못함(이미 종료): ${message}` });
      return;
    }
    const logTail = this.log.filter((e) => e.kind !== 'progress').slice(-40).map(renderWorkerEvent).join('\n').slice(-4000);
    this.pendingRestart = this.spec.steerArgs({ message, sessionId: this.sessionId, logTail });
    const relaunched = new Promise<void>((resolve) => { this.relaunched = resolve; });
    this.push({ kind: 'text', at: this.at(), text: `[walter] 지시 전달, 수행원을 다시 띄웁니다: ${message}` });
    await proc.kill(this.spec.graceMs);
    await relaunched;
    const failed = this.relaunchError;
    if (failed) {
      // 다시 띄우지 못했다: 정상 종료로 넘기지 않고 엔진에 알린다(WORKER_ERROR → BLOCKED)
      this.relaunchError = null;
      throw new Error(`수행원을 다시 띄우지 못했습니다: ${failed.message}`);
    }
  }

  async stop(reason: 'abort' | 'owner' | 'budget' | 'done'): Promise<void> {
    if (this.finished) return;
    this.stopping = true;
    this.pendingRestart = null;
    this.aborted = reason !== 'done';
    this.push({ kind: 'text', at: this.at(), text: `[walter] 수행원 중단 (${reason})` });
    await this.proc?.kill(this.spec.graceMs);
    await this.done;
  }

  private at(): string {
    return new Date().toISOString();
  }

  private push(event: WorkerEvent): void {
    this.log.push(event);
  }

  private async launch(args: string[]): Promise<void> {
    const { order } = this.spec;
    const proc = await spawnLogged({
      bin: this.spec.bin, args, cwd: order.workdir, env: this.spec.env,
      stdoutPath: path.join(order.runDir, 'stdout.jsonl'),
      stderrPath: path.join(order.runDir, 'stderr.log'),
      onLine: (line) => this.onLine(line),
      onErrLine: (line) => this.push({ kind: 'text', at: this.at(), text: `[stderr] ${clip(line, 1000)}` }),
    });
    this.proc = proc;
    this.pid = proc.pid;
    fs.writeFileSync(path.join(order.runDir, 'worker.pid'), `${proc.pid}\n`);
    void proc.exited.then((exit) => this.onExit(proc, exit));
  }

  private onLine(line: string): void {
    // 파싱 실패가 작업 실패가 되면 안 된다: 모르는 줄은 text로 남긴다.
    let parsed: ParsedLine;
    try {
      parsed = this.spec.parseLine(line, this.at());
    } catch {
      parsed = { events: [{ kind: 'text', at: this.at(), text: clip(line) }] };
    }
    if (parsed.sessionId) this.sessionId = parsed.sessionId;
    if (parsed.finalMessage !== undefined) this.finalMessage = parsed.finalMessage;
    if (parsed.denials) this.denials = [...new Set([...this.denials, ...parsed.denials])];
    for (const event of parsed.events) {
      if (event.kind === 'text' && isMarker(event.text)) {
        // 생성 중 조각은 초당 수십 줄이 온다. 표식은 종류마다 관찰 주기에 한 번만 남긴다(진전으로 세기에는 그것으로 충분하다).
        // 조각이 계속 오는 한 주기마다 다시 남으므로, 오래 쓰는 수행원이 조용해 보이지 않는다
        const now = Date.now();
        if (now - (this.markerAt.get(event.text) ?? -Infinity) < this.spec.progressMs) continue;
        this.markerAt.set(event.text, now);
      } else if (event.kind === 'text' && event.from !== 'tool' && !isTagged(event.text)) {
        this.lastText = event.text; // 수행원이 직접 쓴 마지막 글(최종 보고가 따로 없을 때 쓴다). 표식·도구 출력은 아니다
      }
      this.push(event);
    }
  }

  private async onExit(proc: Spawned, exit: { code: number | null; signal: string | null }): Promise<void> {
    this.signals.push(...proc.signals);
    this.push({ kind: 'exit', at: this.at(), code: exit.code, signal: exit.signal });
    const restart = this.pendingRestart;
    this.pendingRestart = null;
    const relaunched = this.relaunched;
    this.relaunched = null;
    if (restart && !this.stopping) {
      try {
        await this.launch(restart);
        relaunched?.();
        // 다시 띄우는 사이에 중단 요청이 들어왔다면, 새로 뜬 프로세스를 남기지 않는다
        if (this.stopping) void this.proc?.kill(this.spec.graceMs);
        return;
      } catch (err) {
        this.relaunchError = err as Error;
        this.aborted = true; // 우리가 끊었고 다시 잇지 못한 실행이다
        this.push({ kind: 'error', at: this.at(), message: `다시 띄우지 못함: ${(err as Error).message}` });
      }
    }
    relaunched?.();
    this.finalize(exit);
  }

  private counts(): { commits: string[]; files: string[] } {
    if (!this.isGit) return { commits: [], files: [] };
    const { workdir } = this.spec.order;
    return { commits: commitsSince(workdir, this.base), files: filesChangedSince(workdir, this.base) };
  }

  private measure(extraLines = 0): void {
    if (this.finished) return;
    const { commits, files } = this.counts();
    const key = `${commits.length}:${files.length}`;
    if (key === this.lastProgress && extraLines === 0) return;
    this.lastProgress = key;
    this.push({ kind: 'progress', at: this.at(), commits: commits.length, filesTouched: files.length, ...(extraLines > 0 ? { newLines: extraLines } : {}) });
  }

  private observe(): void {
    if (this.finished || !this.spec.observe) return;
    const seen = this.spec.observe();
    for (const text of seen.texts) this.push({ kind: 'text', at: this.at(), text });
    if (seen.newLines > 0) this.measure(seen.newLines);
  }

  private finalize(exit: { code: number | null; signal: string | null }): void {
    if (this.finished) return;
    this.observe();
    for (const timer of this.timers) clearInterval(timer);
    const { commits, files } = this.counts();
    this.push({ kind: 'progress', at: this.at(), commits: commits.length, filesTouched: files.length });
    this.finished = true;
    const { order } = this.spec;
    const result: WorkerResult = {
      exitCode: exit.code, signal: exit.signal, durationMs: Date.now() - this.startedAt,
      commits, filesTouched: files,
      finalMessage: this.finalMessage || this.lastText,
      aborted: this.aborted,
      logPath: path.join(order.runDir, 'stdout.jsonl'),
      ...(this.denials.length > 0 ? { permissionDenials: this.denials } : {}),
    };
    writeJson(path.join(order.runDir, 'result.json'), result);
    fs.rmSync(path.join(order.runDir, 'worker.pid'), { force: true });
    this.settle(result);
  }
}
