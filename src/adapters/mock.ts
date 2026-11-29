import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkerAdapter, WorkerEvent, WorkerHandle, WorkerOrder, WorkerResult } from '../types.js';
import { git, isRepoRoot } from '../util/diff.js';
import { appendLine, ensureDir, readJson, writeJson } from '../util/fsx.js';
import type { Clock } from '../util/time.js';

export interface MockStep {
  emit?: string;                  // 수행원이 쓴 글
  run?: { command: string; output: string };   // 명령 실행과 그 출력(도구가 낸 출력으로 기록된다)
  error?: string;
  deny?: string;                  // 권한에 막힌 도구 호출을 흉내 낸다
  write?: { path: string; content: string };
  commit?: string;
  exit?: number;
  sleepMs?: number;
}

export type MockScript = MockStep[] | ((order: WorkerOrder) => MockStep[]);

export interface MockAdapterOptions {
  clock: Clock;
  script?: MockScript;            // 테스트가 직접 넣는 스크립트
  scriptPath?: string | null;     // WALTER_MOCK_SCRIPT
  scriptsDir?: string;            // 기본 test/fixtures/scripts
  stepDelayMs?: number;           // WALTER_MOCK_DELAY_MS: 데모에서 단계마다 쉬어 가게 한다
}

/** dist/src/adapters/mock.js 기준으로 저장소의 test/fixtures를 찾는다. */
export function fixturesDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'test', 'fixtures');
}

const fill = (text: string, order: WorkerOrder): string => text
  .replaceAll('{{milestoneId}}', order.milestoneId)
  .replaceAll('{{attempt}}', String(order.attempt))
  .replaceAll('{{reason}}', order.reason)
  .replaceAll('{{runId}}', order.runId);

export class MockHandle implements WorkerHandle {
  readonly worker = 'mock' as const;
  readonly runId: string;
  readonly steers: string[] = [];
  readonly signals: string[] = [];
  stopReason: string | null = null;
  private readonly log: WorkerEvent[] = [];
  private readonly commits: string[] = [];
  private readonly files: string[] = [];
  private readonly denials: string[] = [];
  private lastText = '';
  private finished = false;
  private readonly startedAt: number;
  private readonly done: Promise<WorkerResult>;
  private settle!: (result: WorkerResult) => void;

  constructor(private readonly order: WorkerOrder, private queue: MockStep[], private readonly clock: Clock, private readonly onStop: (reason: string) => void) {
    this.runId = order.runId;
    this.startedAt = clock.now().getTime();
    this.done = new Promise((resolve) => { this.settle = resolve; });
    ensureDir(order.runDir);
  }

  /** 첫 sleep 전까지는 동기로 실행된다. 가상 시계와 함께 쓰면 순서가 결정론적이다. */
  async play(): Promise<void> {
    while (this.queue.length > 0 && !this.finished) {
      const step = this.queue.shift() as MockStep;
      this.apply(step);
      if (this.finished) return;
      if (step.sleepMs && step.sleepMs > 0) await this.clock.sleep(step.sleepMs);
    }
    if (!this.finished) this.finish(0, null, false);
  }

  events(cursor: number): WorkerEvent[] {
    return this.log.slice(cursor);
  }

  waitDone(): Promise<WorkerResult> {
    return this.done;
  }

  async steer(message: string): Promise<void> {
    this.steers.push(message);
    if (!this.finished) this.queue.unshift({ emit: `STEER 수신: ${message}` });
  }

  async stop(reason: 'abort' | 'owner' | 'budget' | 'done'): Promise<void> {
    if (this.finished) return;
    this.stopReason = reason;
    this.signals.push('SIGTERM');
    this.onStop(reason);
    this.finish(null, 'SIGTERM', reason !== 'done');
  }

  private push(event: WorkerEvent): void {
    this.log.push(event);
    appendLine(path.join(this.order.runDir, 'stdout.jsonl'), JSON.stringify(event));
  }

  private progress(): void {
    this.push({ kind: 'progress', at: this.clock.now().toISOString(), commits: this.commits.length, filesTouched: this.files.length });
  }

  private apply(step: MockStep): void {
    const at = this.clock.now().toISOString();
    if (step.emit !== undefined) {
      this.lastText = fill(step.emit, this.order);
      this.push({ kind: 'text', at, text: this.lastText });
    }
    if (step.run) {
      this.push({ kind: 'tool', at, name: 'bash', summary: fill(step.run.command, this.order) });
      this.push({ kind: 'text', at, text: `[result] ${fill(step.run.output, this.order)}`, from: 'tool' });
    }
    if (step.error !== undefined) this.push({ kind: 'error', at, message: fill(step.error, this.order) });
    if (step.deny !== undefined) {
      this.denials.push(step.deny);
      this.push({ kind: 'error', at, message: `[permission] ${step.deny} 실행이 승인되지 않음` });
    }
    if (step.write) {
      const relative = fill(step.write.path, this.order);
      const target = path.resolve(this.order.workdir, relative);
      const inside = target.startsWith(path.resolve(this.order.workdir) + path.sep);
      if (!inside || relative.split(/[\\/]/).includes('..')) {
        this.push({ kind: 'error', at, message: `write 거부: 작업 폴더 밖 경로 ${relative}` });
      } else {
        ensureDir(path.dirname(target));
        fs.writeFileSync(target, fill(step.write.content, this.order));
        if (!this.files.includes(relative)) this.files.push(relative);
        this.push({ kind: 'tool', at, name: 'write', summary: relative });
        this.progress();
      }
    }
    if (step.commit !== undefined && isRepoRoot(this.order.workdir)) {
      git(this.order.workdir, ['add', '-A']);
      const committed = git(this.order.workdir, ['-c', 'user.name=walter-mock', '-c', 'user.email=mock@walter.local', 'commit', '-q', '-m', fill(step.commit, this.order)]);
      if (committed.ok) {
        this.commits.push(git(this.order.workdir, ['rev-parse', 'HEAD']).out);
        this.push({ kind: 'tool', at, name: 'commit', summary: fill(step.commit, this.order) });
        this.progress();
      } else {
        this.push({ kind: 'text', at, text: '커밋할 변경 없음' });
      }
    }
    if (step.exit !== undefined) this.finish(step.exit, null, false);
  }

  private finish(code: number | null, signal: string | null, aborted: boolean): void {
    if (this.finished) return;
    this.finished = true;
    this.push({ kind: 'exit', at: this.clock.now().toISOString(), code, signal });
    const result: WorkerResult = {
      exitCode: code, signal, durationMs: this.clock.now().getTime() - this.startedAt,
      commits: [...this.commits], filesTouched: [...this.files], finalMessage: this.lastText, aborted,
      logPath: path.join(this.order.runDir, 'stdout.jsonl'),
      ...(this.denials.length > 0 ? { permissionDenials: [...this.denials] } : {}),
    };
    writeJson(path.join(this.order.runDir, 'result.json'), result);
    this.settle(result);
  }
}

/** 픽스처 스크립트를 재생하는 수행원. 테스트와 오프라인 데모가 쓴다. */
export class MockAdapter implements WorkerAdapter {
  readonly id = 'mock' as const;
  readonly starts: WorkerOrder[] = [];
  readonly handles: MockHandle[] = [];
  readonly stops: Array<{ runId: string; reason: string }> = [];

  constructor(private readonly opts: MockAdapterOptions) {}

  async probe(): Promise<{ available: boolean; version: string | null; detail: string }> {
    return { available: true, version: '내장', detail: '픽스처 스크립트 재생(테스트·데모용)' };
  }

  private script(order: WorkerOrder): MockStep[] {
    const { script, scriptPath } = this.opts;
    if (script) return typeof script === 'function' ? script(order) : script.map((step) => ({ ...step }));
    const dir = this.opts.scriptsDir ?? path.join(fixturesDir(), 'scripts');
    const candidates = [
      ...(scriptPath ? [path.resolve(scriptPath)] : []),
      path.join(dir, `${order.milestoneId}-${order.reason}.json`),
      path.join(dir, `${order.milestoneId}.json`),
      path.join(dir, 'default.json'),
    ];
    for (const file of candidates) {
      const steps = readJson<MockStep[]>(file);
      if (Array.isArray(steps)) return steps;
      if (file === candidates[0] && scriptPath) throw new Error(`mock 스크립트를 읽을 수 없습니다: ${file}`);
    }
    throw new Error(`mock 스크립트가 없습니다 (${dir}/default.json)`);
  }

  async start(order: WorkerOrder): Promise<WorkerHandle> {
    this.starts.push(order);
    const delay = this.opts.stepDelayMs ?? 0;
    const steps = this.script(order).map((step) => (delay > 0 ? { ...step, sleepMs: Math.max(step.sleepMs ?? 0, delay) } : step));
    const handle = new MockHandle(order, steps, this.opts.clock, (reason) => this.stops.push({ runId: order.runId, reason }));
    this.handles.push(handle);
    void handle.play();
    return handle;
  }
}
