import * as path from 'node:path';
import * as fs from 'node:fs';
import { binFor, detectConfig, resolveAdapter, type Detectable } from './adapters/index.js';
import { fixturesDir } from './adapters/mock.js';
import { Engine, exitCodeFor } from './orchestrator/engine.js';
import type { EngineDeps } from './orchestrator/effects.js';
import { butlerTag, renderQuestionCard, tag } from './report.js';
import { CliButlerRunner } from './runners/cli.js';
import { MockButlerRunner, loadMockScenario } from './runners/mock.js';
import type { ButlerRunner } from './runners/types.js';
import { DEFAULT_CONFIG, Store } from './store.js';
import type {
  ButlerBackend, EventLine, GoalState, Limits, OwnerQuestion, WalterConfig, WorkerAdapter, WorkerId,
} from './types.js';
import { excludeWalterDir, prepareWorkspace, repoSnapshot } from './util/diff.js';
import { readText } from './util/fsx.js';
import { newGoalId } from './util/ids.js';
import { isAlive, terminate, captureSync } from './util/proc.js';
import { RealClock, type Clock } from './util/time.js';

export { Engine, exitCodeFor } from './orchestrator/engine.js';
export { reduce, IllegalTransitionError } from './orchestrator/reducer.js';

/** 사용법·입력 오류. CLI가 종료 코드 2로 바꾼다. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface OrchestratorOptions {
  repoPath: string;
  clock?: Clock;
  runner?: ButlerRunner;                          // 테스트가 MockButlerRunner를 꽂는다
  adapterFor?: (id: WorkerId) => WorkerAdapter;   // 테스트가 mock 어댑터를 꽂는다
  out?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface StartOptions {
  workers?: WorkerId[];
  backend?: ButlerBackend;
  dryRun?: boolean;
  maxHours?: number;
  allowDirty?: boolean;
  attach?: string[];
  limits?: Partial<Limits>;
}

export interface Outcome { code: number; state: GoalState }

const ALL_WORKERS: WorkerId[] = ['sz', 'claude', 'codex', 'mock'];
const DEFAULT_WORKERS: WorkerId[] = ['sz', 'claude', 'codex'];

/** start / resume / answer / steer / feedback. 엔진·어댑터·러너·저장소를 조립한다. */
export class Orchestrator {
  readonly store: Store;
  readonly clock: Clock;
  private readonly out: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly adapters = new Map<WorkerId, WorkerAdapter>();
  private engine: Engine | null = null;

  constructor(private readonly opts: OrchestratorOptions) {
    this.store = new Store(path.resolve(opts.repoPath));
    this.clock = opts.clock ?? new RealClock();
    this.out = opts.out ?? ((line) => process.stdout.write(`${line}\n`));
    this.env = opts.env ?? process.env;
  }

  private now(): string {
    return this.clock.now().toISOString();
  }

  private adapterFor(id: WorkerId, config: WalterConfig): WorkerAdapter {
    let adapter = this.adapters.get(id);
    if (!adapter) {
      adapter = this.opts.adapterFor?.(id)
        ?? resolveAdapter(id, { config, env: this.env, clock: this.clock, repoPath: this.store.repoPath });
      this.adapters.set(id, adapter);
    }
    return adapter;
  }

  /**
   * 집사 두뇌 CLI에 넘길 모델·플래그. 설정의 butler 블록은 butler.backend용이다.
   * 다른 백엔드로 부를 때(--backend, 또는 그렇게 시작한 목표의 resume)는 그 값을 넘기지 않고,
   * 그 CLI의 --help에서 다시 정한다(claude용 플래그를 codex에 넘기면 호출이 전부 실패한다).
   */
  private async butlerCli(backend: 'claude' | 'codex', config: WalterConfig): Promise<{ butler: WalterConfig['butler']; note: string | null }> {
    if (backend === config.butler.backend) return { butler: config.butler, note: null };
    const fresh: WalterConfig = { ...config, butler: { ...DEFAULT_CONFIG.butler, backend, timeoutMs: config.butler.timeoutMs } };
    const detected = await detectConfig(fresh, this.env, ['butler']);
    const flags = detected.config.butler.extraArgs.map((arg) => arg || '""').join(' ') || '(플래그 없음)';
    return {
      butler: detected.config.butler,
      note: `집사 두뇌 ${backend}: ${flags} — 설정(${this.store.configPath})의 butler는 ${config.butler.backend}용이라 넘기지 않고, ${backend} --help에서 확인한 값을 씁니다`,
    };
  }

  private async runnerFor(backend: ButlerBackend, goalId: string, config: WalterConfig, workdir: string, announce: boolean): Promise<ButlerRunner> {
    if (this.opts.runner) return this.opts.runner;
    if (backend === 'mock') {
      // 시나리오는 목표에 남긴다: approve·resume·retro를 환경변수 없이 쳐도 같은 스크립트를 이어서 읽는다
      const saved = readText(this.store.goalFile(goalId, 'mock-scenario'))?.trim();
      const scenario = this.env.WALTER_MOCK_SCENARIO || saved || 'demo';
      const queues = loadMockScenario(scenario, fixturesDir());
      if (scenario !== saved) this.store.writeGoalFile(goalId, 'mock-scenario', `${scenario}\n`);
      return new MockButlerRunner(queues, this.store.goalFile(goalId, 'mock-cursor.json'));
    }
    const { butler, note } = await this.butlerCli(backend, config);
    if (note && announce) this.out(`${tag('init')}${note}`);
    return new CliButlerRunner({
      backend,
      bin: binFor(backend, { env: this.env, config: config.adapters[backend] }),
      model: butler.model,
      extraArgs: butler.extraArgs,
      systemPromptFlag: butler.systemPromptFlag ?? null,
      cwd: fs.existsSync(workdir) ? workdir : this.store.repoPath,
      env: this.env,
    });
  }

  private async build(state: GoalState | null, goalId: string, backend: ButlerBackend, workers: WorkerId[], workdir: string): Promise<Engine> {
    const config = this.store.loadConfig();
    const deps: EngineDeps = {
      store: this.store,
      runner: await this.runnerFor(backend, goalId, config, workdir, state === null),
      adapterFor: (id) => this.adapterFor(id, config),
      clock: this.clock,
      out: this.out,
      butlerTimeoutMs: config.butler.timeoutMs,
      workerArgs: (id) => (id === 'mock' ? [] : config.adapters[id].extraArgs),
    };
    this.engine = new Engine(deps, state);
    return this.engine;
  }

  /** .walter/가 없으면 만든다. 실제 CLI를 쓸 때만 --help를 읽어 기본 플래그를 정한다(mock만 쓰면 아무것도 부르지 않는다). */
  async ensureInit(which: Detectable[]): Promise<{ created: string[]; notes: string[] }> {
    if (this.store.exists()) return { created: [], notes: [] };
    const detected = which.length > 0 ? await detectConfig(DEFAULT_CONFIG, this.env, which) : { config: DEFAULT_CONFIG, notes: [] };
    return { created: this.store.init(detected.config), notes: detected.notes };
  }

  /** 잠금을 쥐고 실행하고, 끝나면(예외 포함) 수행원을 정리하고 잠금을 푼다. */
  private async locked<T>(goalId: string, action: () => Promise<T>): Promise<T> {
    const release = this.store.lock(goalId, this.now());
    try {
      return await action();
    } finally {
      await this.engine?.effects.shutdown();
      release();
    }
  }

  private requireGoal(goalId?: string): string {
    const id = goalId ?? this.store.activeGoalId();
    if (!id) throw new UsageError(`목표가 없습니다 (${this.store.root}). 먼저 walter run "<요청>"`);
    if (!this.store.loadSnapshot(id)) throw new UsageError(`목표 ${id}를 찾지 못했습니다 (${this.store.goalDir(id)})`);
    return id;
  }

  private load(goalId: string): GoalState {
    const state = this.store.loadSnapshot(goalId);
    if (!state) throw new UsageError(`목표 ${goalId}의 상태를 읽을 수 없습니다`);
    return state;
  }

  // ── 명령 ──

  async start(request: string, o: StartOptions = {}): Promise<Outcome> {
    if (!request.trim()) throw new UsageError('요청문이 비어 있습니다');
    // 주인이 준 자료를 읽지 못한 채로 몇 시간짜리 일을 시작하지 않는다. 집사를 부르기 전에 확인한다
    const attachments = (o.attach ?? []).map((file) => path.resolve(this.store.repoPath, file));
    for (const file of attachments) {
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile() || readText(file) === null) {
        throw new UsageError(`첨부 파일을 읽을 수 없습니다: ${file}`);
      }
    }
    const workers = o.workers ?? DEFAULT_WORKERS;
    for (const id of workers) if (!ALL_WORKERS.includes(id)) throw new UsageError(`모르는 수행원: ${id} (sz, claude, codex, mock 중에서)`);
    const real = workers.filter((id): id is 'sz' | 'claude' | 'codex' => id !== 'mock');
    const wantsRealButler = o.backend ? o.backend !== 'mock' : real.length > 0;
    const init = await this.ensureInit(this.opts.runner ? real : [...real, ...(wantsRealButler ? ['butler' as const] : [])]);
    for (const note of init.notes) this.out(`${tag('init')}${note}`);
    excludeWalterDir(this.store.repoPath);
    let config = this.store.loadConfig();
    if (o.workers?.includes('sz') && config.adapters.sz.enabled !== true) {
      // 주인이 sz를 직접 지목했다: 설치돼 있다는 뜻으로 받아들이고 설정에 남긴다(resume 때도 같아야 한다)
      config = { ...config, adapters: { ...config.adapters, sz: { ...config.adapters.sz, enabled: true } } };
      this.store.saveConfig(config);
      this.out(`${tag('init')}--worker sz로 지목해 sz 수행원을 켰습니다 (${this.store.configPath}의 adapters.sz.enabled=true)`);
    }
    const repo = repoSnapshot(this.store.repoPath);
    if (repo.isGit && repo.dirty && !o.allowDirty) {
      throw new UsageError('작업 트리에 커밋되지 않은 변경이 있습니다. 커밋하거나 stash한 뒤 다시 실행하세요. 그대로 진행하려면 --allow-dirty (커밋 안 된 변경은 walter 작업 브랜치에 포함되지 않습니다)');
    }
    const backend = o.backend ?? (workers.every((id) => id === 'mock') ? 'mock' : config.butler.backend);
    const probes = [];
    for (const id of workers) probes.push({ id, probe: await this.adapterFor(id, config).probe() });
    if (!probes.some((p) => p.probe.available)) {
      throw new UsageError(`쓸 수 있는 수행원이 없습니다 — ${probes.map((p) => `${p.id}: ${p.probe.detail}`).join(' / ')}. walter doctor로 확인하세요`);
    }
    const at = this.clock.now();
    const goalId = newGoalId(at);
    const space = o.dryRun
      ? { workdir: this.store.repoPath, branch: null as string | null, note: 'dry-run: 브랜치·worktree를 만들지 않음' }
      : prepareWorkspace(this.store.repoPath, goalId);
    const limits = this.store.limits({ ...(o.maxHours ? { maxWallClockMs: Math.round(o.maxHours * 3600000) } : {}), ...(o.limits ?? {}) });
    return this.locked(goalId, async () => {
      const where = space.branch ? `worktree ${path.relative(this.store.repoPath, space.workdir) || '.'} · branch ${space.branch}` : space.note;
      this.out(`${tag('init')}goal ${goalId} · ${where}`);
      const engine = await this.build(null, goalId, backend, workers, space.workdir);
      const code = await engine.run([{
        type: 'GOAL_CREATED', at: at.toISOString(), goalId, request, repoPath: this.store.repoPath,
        workdir: space.workdir, branch: space.branch, limits, workers, backend, dryRun: o.dryRun ?? false, attachments,
      }]);
      return { code, state: engine.state as GoalState };
    });
  }

  async resume(goalId?: string): Promise<Outcome> {
    const id = goalId ?? this.store.activeGoalId();
    if (!id) throw new UsageError(`이어갈 목표가 없습니다 (${this.store.root}). 먼저 walter run "<요청>"`);
    if (!fs.existsSync(this.store.goalFile(id, 'events.jsonl'))) throw new UsageError(`목표 ${id}를 찾지 못했습니다 (${this.store.goalDir(id)})`);
    return this.locked(id, async () => {
      await cleanupStaleWorkers(this.store, id, this.out);
      const { state, engine, asked } = await this.open(id);
      if (state.phase === 'DONE') {
        this.out(`${tag('done')}이미 끝난 목표입니다 · ${state.reportPath}`);
        return { code: 0, state };
      }
      if (state.phase === 'AWAITING_OWNER') {
        if (!asked) for (const question of this.openQuestions(state)) this.out(renderQuestionCard(question));
        return { code: 3, state };
      }
      this.out(`${tag('resume')}goal ${id} · ${state.phase}에서 이어 갑니다`);
      const code = await engine.run([{ type: 'OWNER_RESUME', at: this.now() }]);
      return { code, state: engine.state as GoalState };
    });
  }

  /**
   * 목표를 연다. 항상 복구부터 한다: 스냅샷 + 그 뒤 이벤트 재생, 잘린 마지막 줄은 보존해 옮긴다(§11.2).
   * 그래야 어떤 명령(approve, retro, resume)도 반쪽 줄 뒤에 새 이벤트를 이어 붙이지 않는다.
   */
  private async open(id: string): Promise<{ state: GoalState; engine: Engine; asked: boolean }> {
    const recovered = this.store.recover(id, this.now());
    for (const note of recovered.notes) this.out(`${tag('recover')}${note}`);
    const state = recovered.state;
    const engine = await this.build(state, id, state.butlerBackend, state.workers, state.workdir);
    for (const effect of recovered.effects) await engine.effects.run(effect, state); // 복구가 올린 질문 카드
    return { state, engine, asked: recovered.effects.length > 0 };
  }

  openQuestions(state: GoalState): OwnerQuestion[] {
    return [...(state.pendingQuestion ? [state.pendingQuestion] : []), ...state.questionQueue];
  }

  /** 질문 카드에 답을 적고 OWNER_ANSWERED를 남긴다. resume=true면 바로 이어서 실행한다. */
  async answer(questionId: string, choiceId: string | null, note: string | null, o: { resume?: boolean; goalId?: string } = {}): Promise<Outcome> {
    const id = o.goalId ?? this.store.listGoals().find((goal) => {
      const snapshot = this.store.loadSnapshot(goal);
      return snapshot ? this.openQuestions(snapshot).some((q) => q.id === questionId) : false;
    });
    if (!id) throw new UsageError(`열려 있는 질문이 아닙니다: ${questionId} (walter status로 확인)`);
    return this.locked(id, async () => {
      const { state, engine } = await this.open(id);
      const question = this.openQuestions(state).find((q) => q.id === questionId);
      if (state.phase !== 'AWAITING_OWNER' || !question) throw new UsageError(`열려 있는 질문이 아닙니다: ${questionId}`);
      if (choiceId !== null && !question.options.some((option) => option.id === choiceId)) {
        throw new UsageError(`질문 ${questionId}에 선택지 ${choiceId}가 없습니다 (${question.options.map((x) => x.id).join(', ')} 중에서)`);
      }
      const engineAuthored = question.options.some((option) => option.action !== undefined);
      if (choiceId === null && engineAuthored && question.defaultOptionId === null) {
        throw new UsageError(`이 질문은 선택이 필요합니다: walter approve ${questionId} --choose N`);
      }
      if (choiceId === null && note === null && question.defaultOptionId === null) {
        throw new UsageError(`답이 비어 있습니다: --choose N 또는 --note "..."를 주세요`);
      }
      const chosen = choiceId ?? question.defaultOptionId;
      this.store.answerQuestion(id, questionId, chosen, note);
      await engine.dispatch({ type: 'OWNER_ANSWERED', at: this.now(), questionId, choiceId: chosen, note }, !o.resume);
      const after = engine.state as GoalState;
      if (after.phase === 'AWAITING_OWNER') {
        this.out(`답을 기록했습니다. 남은 질문 ${this.openQuestions(after).length}개: ${this.openQuestions(after).map((q) => q.id).join(', ')}`);
        return { code: 3, state: after };
      }
      if (!o.resume) {
        this.out(after.phase === 'BLOCKED' ? `답을 기록했습니다. 목표를 중단했습니다 · ${after.reportPath}` : '답을 기록했습니다. 이어서 실행하려면: walter resume');
        return { code: after.phase === 'BLOCKED' ? 4 : 0, state: after };
      }
      const code = await engine.run();
      return { code, state: engine.state as GoalState };
    });
  }

  /** 실행 중인 목표에 주인 지시를 넣는다(다음 poll에 반영). 실행 중이 아니면 다음 RUNNING 때 반영된다. */
  steer(text: string, o: { abort?: boolean; goalId?: string } = {}): GoalState {
    if (!text.trim()) throw new UsageError('지시 문구가 비어 있습니다');
    const id = this.requireGoal(o.goalId);
    this.store.appendInbox(id, { at: this.now(), kind: o.abort ? 'abort' : 'steer', text });
    const state = this.load(id);
    const what = o.abort ? '중단 요청을 넣었습니다.' : '지시를 넣었습니다.';
    this.out(state.phase === 'RUNNING'
      ? `${what} 다음 관찰(${Math.round(state.limits.pollIntervalMs / 1000)}초 이내)에 반영됩니다.`
      : `${what} 지금은 ${state.phase} 단계라, 수행원이 다시 돌 때 반영됩니다.`);
    return state;
  }

  /** 끝난 목표에 피드백을 붙여 7번 집사를 다시 돌리고 프로파일을 갱신한다. */
  async feedback(text: string, goalId?: string): Promise<Outcome> {
    if (!text.trim()) throw new UsageError('피드백이 비어 있습니다');
    const id = this.requireGoal(goalId);
    return this.locked(id, async () => {
      const { state, engine } = await this.open(id);
      if (state.phase !== 'DONE') throw new UsageError(`피드백은 끝난 목표에만 붙일 수 있습니다 (지금 ${state.phase})`);
      this.out(`${butlerTag('retro')}피드백 접수: ${text}`);
      const code = await engine.run([{ type: 'OWNER_FEEDBACK', at: this.now(), text }]);
      const after = engine.state as GoalState;
      if (after.phase === 'DONE' && after.blockedReason) {
        // 끝난 목표는 끝난 그대로 둔다. 피드백만 반영되지 않았다.
        this.out(`${butlerTag('retro')}피드백을 반영하지 못했습니다: ${after.blockedReason}. 다시 시도하려면 같은 명령을 한 번 더 실행하세요`);
        return { code: 4, state: after };
      }
      return { code, state: after };
    });
  }

  status(goalId?: string): { state: GoalState; lines: EventLine[] } {
    const id = this.requireGoal(goalId);
    return { state: this.load(id), lines: this.store.readEvents(id).lines };
  }

  /** SIGINT/SIGTERM에서 부른다: 띄워 둔 수행원을 남기지 않는다. */
  async shutdown(): Promise<void> {
    await this.engine?.effects.shutdown();
  }
}

/** `ps`로 그 pid의 명령줄을 본다. 볼 수 없으면 null. */
export function commandOfPid(pid: number): string | null {
  const ps = captureSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { timeoutMs: 5000 });
  return ps.error === null && ps.code === 0 && ps.stdout.trim() ? ps.stdout.trim() : null;
}

/**
 * 엔진이 죽으면서 남긴 수행원 프로세스를 정리한다(자식 프로세스를 남기지 않는다).
 * pid가 다른 프로세스에 재사용됐을 수 있으므로, 명령줄에 이 목표의 id가 보일 때만 끝낸다.
 * 확인할 수 없으면 건드리지 않고 알린다.
 */
export async function cleanupStaleWorkers(
  store: Store, goalId: string, out: (line: string) => void, lookup: (pid: number) => string | null = commandOfPid,
): Promise<number[]> {
  const runs = path.join(store.goalDir(goalId), 'runs');
  if (!fs.existsSync(runs)) return [];
  const killed: number[] = [];
  for (const run of fs.readdirSync(runs)) {
    const pidFile = path.join(runs, run, 'worker.pid');
    if (!fs.existsSync(pidFile)) continue;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
      fs.rmSync(pidFile, { force: true });
      continue;
    }
    const command = lookup(pid);
    if (command !== null && command.includes(goalId)) {
      await terminate(pid, 3000);
      killed.push(pid);
      fs.rmSync(pidFile, { force: true });
      out(`${tag('recover')}남아 있던 수행원 프로세스(pid ${pid}, ${run})를 끝냈습니다`);
    } else {
      out(`${tag('recover')}pid ${pid}(${run})가 살아 있지만 이 목표의 수행원인지 확인하지 못해 건드리지 않았습니다. 직접 확인하세요: ps -p ${pid}`);
    }
  }
  return killed;
}
