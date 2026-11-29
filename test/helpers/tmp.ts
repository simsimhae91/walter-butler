import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter, type MockScript } from '../../src/adapters/mock.js';
import type { ButlerContext } from '../../src/butlers/index.js';
import { Orchestrator } from '../../src/orchestrator.js';
import { reduce } from '../../src/orchestrator/reducer.js';
import { MockButlerRunner, type MockQueues } from '../../src/runners/mock.js';
import type {
  ButlerPurpose, ButlerReport, Effect, GoalState, Limits, ReduceResult, WalterEvent, WorkerOrder, WorkerResult,
} from '../../src/types.js';
import { DEFAULT_LIMITS } from '../../src/types.js';
import { FakeClock } from '../../src/util/time.js';

/** dist/test/helpers → 저장소의 test/fixtures (픽스처는 tsc 대상이 아니라 원본을 읽는다). */
export function fixturesRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'test', 'fixtures');
}

export function fx<T extends object = Record<string, unknown>>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesRoot(), 'butlers', `${name}.json`), 'utf8')) as T;
}

export function fakeBin(name: 'fake-claude.mjs' | 'fake-codex.mjs'): string {
  const file = path.join(fixturesRoot(), 'bin', name);
  fs.chmodSync(file, 0o755);
  return file;
}

export function tmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'walter-test-')));
}

export function rm(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function sh(cwd: string, bin: string, args: string[]): string {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 임시 폴더 안에 커밋 하나짜리 git 저장소 repo/를 만든다. */
export function gitRepo(parent: string = tmpDir()): string {
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'git', ['init', '-q', '-b', 'main']);
  sh(repo, 'git', ['config', 'user.email', 'test@walter.local']);
  sh(repo, 'git', ['config', 'user.name', 'walter-test']);
  sh(repo, 'git', ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  sh(repo, 'git', ['add', '-A']);
  sh(repo, 'git', ['commit', '-q', '-m', 'init']);
  return repo;
}

export const TEST_LIMITS: Limits = { ...DEFAULT_LIMITS, pollIntervalMs: 1000 };

export interface Harness {
  root: string;
  repo: string;
  clock: FakeClock;
  runner: MockButlerRunner;
  adapter: MockAdapter;
  out: string[];
  orch: Orchestrator;
  goalDir(state: GoalState): string;
  events(state: GoalState): Array<{ seq: number; event: WalterEvent; effects?: Effect[] }>;
  cleanup(): void;
}

/** mock 집사 + mock 수행원 + 가상 시계로 조립한 오케스트레이터. 네트워크도 실제 CLI도 없다. */
export function harness(queues: MockQueues, o: { script?: MockScript; git?: boolean } = {}): Harness {
  const root = tmpDir();
  const repo = o.git === false ? path.join(root, 'repo') : gitRepo(root);
  fs.mkdirSync(repo, { recursive: true });
  const clock = new FakeClock();
  const runner = new MockButlerRunner(queues);
  const adapter = new MockAdapter({ clock, ...(o.script ? { script: o.script } : {}) });
  const out: string[] = [];
  const orch = new Orchestrator({ repoPath: repo, clock, runner, adapterFor: () => adapter, out: (line) => out.push(line), env: {} });
  const goalDir = (state: GoalState): string => path.join(repo, '.walter', 'goals', state.goalId);
  return {
    root, repo, clock, runner, adapter, out, orch, goalDir,
    events: (state) => fs.readFileSync(path.join(goalDir(state), 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    cleanup: () => rm(root),
  };
}

export const START = { workers: ['mock' as const], limits: { pollIntervalMs: 1000 } };

// ── 리듀서 테스트용 이벤트 조립 ──

const T0 = Date.parse('2026-11-29T08:00:00.000Z');
export const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

export function created(limits: Partial<Limits> = {}): WalterEvent {
  return {
    type: 'GOAL_CREATED', at: at(0), goalId: 'g-20261129-1700-test', request: '간단한 할 일 앱 CLI를 만들어줘',
    repoPath: '/tmp/repo', workdir: '/tmp/repo', branch: null, limits: { ...DEFAULT_LIMITS, ...limits }, workers: ['mock'], backend: 'mock',
  };
}

export function reported(role: ButlerReport['role'], purpose: ButlerPurpose, report: unknown, seconds = 1): WalterEvent {
  return { type: 'BUTLER_REPORTED', at: at(seconds), purpose, payload: { role, report } as ButlerReport };
}

export function feed(events: WalterEvent[], from: GoalState | null = null): ReduceResult {
  let result: ReduceResult | null = null;
  let state = from;
  for (const event of events) {
    result = reduce(state, event);
    state = result.state;
  }
  if (!result) throw new Error('이벤트가 없습니다');
  return result;
}

/** 계획(plan 픽스처, 마일스톤 2개)으로 m1 RUNNING까지 간 상태. */
export function runningState(limits: Partial<Limits> = {}): GoalState {
  return feed([
    created(limits),
    reported('intent', 'brief', fx('brief')),
    reported('strategy', 'plan', fx('plan')),
    reported('redteam', 'pre', fx('redteam-pre-pass')),
  ]).state;
}

export function progress(state: GoalState, o: { commits?: number; files?: number; lines?: number; sig?: string | null; repeats?: number; seconds?: number } = {}): WalterEvent {
  return {
    type: 'WORKER_PROGRESS', at: at(o.seconds ?? 10), runId: state.currentRun?.runId ?? '',
    newCommits: o.commits ?? 0, filesTouched: o.files ?? state.lastFilesTouched, newLines: o.lines ?? 0,
    errorSignature: o.sig ?? null, errorRepeats: o.repeats ?? 0,
  };
}

export const RESULT: WorkerResult = {
  exitCode: 0, signal: null, durationMs: 1000, commits: ['abc1234def5678'], filesTouched: ['todo.mjs', 'README.md'],
  finalMessage: '검증: node --test → tests 2, pass 2, fail 0', aborted: false, logPath: '/tmp/none/stdout.jsonl',
};

export function finished(state: GoalState, seconds = 20): WalterEvent {
  return { type: 'WORKER_FINISHED', at: at(seconds), runId: state.currentRun?.runId ?? '', result: RESULT };
}

export const kinds = (effects: Effect[]): string[] => effects.map((e) => e.kind);

/** 집사 검증기에 넘길 최소 맥락. */
export function ctxFor(state: GoalState, purpose: ButlerPurpose, extra: Partial<ButlerContext> = {}): ButlerContext {
  return {
    purpose, state, profile: '# 주인 프로파일\n', recentRetros: [],
    workers: [
      { id: 'mock', probe: { available: true, version: '내장', detail: '' } },
      { id: 'codex', probe: { available: false, version: null, detail: 'ENOENT' } },
    ],
    repo: { isGit: false, head: null, branch: null, dirty: false },
    attachments: [], observation: null, facts: null, digest: [], files: '',
    ...extra,
  };
}

// ── CLI 어댑터 테스트용 ──

export function orderFor(workdir: string, runDir: string, worker: WorkerOrder['worker'] = 'claude', prompt = 'a.txt와 b.txt를 만들어라'): WorkerOrder {
  return {
    goalId: 'g-test', milestoneId: 'm1', attempt: 1, worker, reason: 'work', prompt, workdir,
    briefPath: path.join(runDir, 'brief.md'), planPath: path.join(runDir, 'plan.md'), extraContextPaths: [],
    maxMinutes: 30, steerMessages: [], runId: path.basename(runDir), runDir,
  };
}

export async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('조건을 기다리다 시간 초과');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const argvLog = (file: string): string[][] => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);

