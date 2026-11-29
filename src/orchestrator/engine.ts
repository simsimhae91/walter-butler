import type { Effect, GoalState, WalterEvent } from '../types.js';
import { Effects, type EngineDeps } from './effects.js';
import { reduce } from './reducer.js';

/** 주인 답만 적고 끝낼 때(approve) 실행해도 되는 가벼운 효과. 집사·수행원은 resume 때 부른다. */
const LOCAL_EFFECTS: ReadonlyArray<Effect['kind']> = ['askOwner', 'writeReport', 'updateProfile', 'finish'];

export function exitCodeFor(state: GoalState): number {
  if (state.phase === 'DONE') return 0;
  if (state.phase === 'AWAITING_OWNER') return 3;
  if (state.phase === 'BLOCKED') return 4;
  return 0;
}

/**
 * 엔진 루프(§7.3). 이벤트 하나를 리듀서에 넣고 → 로그에 적고 → 효과를 실행한다.
 * 효과가 만든 이벤트(집사 응답 등)는 다음 관찰보다 먼저 처리한다.
 */
export class Engine {
  readonly effects: Effects;
  private queue: WalterEvent[] = [];
  private tickDue = false;

  constructor(private readonly deps: EngineDeps, public state: GoalState | null) {
    this.effects = new Effects(deps);
    this.effects.dryRun = state?.dryRun ?? false;
  }

  /** 리듀서가 던지는 IllegalTransitionError는 삼키지 않는다. 그 이벤트는 로그에 남지 않는다. */
  async dispatch(event: WalterEvent, localOnly = false): Promise<void> {
    const next = reduce(this.state, event);
    this.deps.store.append(event, next.state, next.effects);
    this.state = next.state;
    this.effects.dryRun = next.state.dryRun;
    const produced: WalterEvent[] = [];
    for (const effect of next.effects) {
      if (localOnly && !LOCAL_EFFECTS.includes(effect.kind)) continue;
      const events = await this.effects.run(effect, this.state);
      produced.push(...events);
      if (this.effects.halted !== null) break;
      if (events.some((e) => e.type === 'WORKER_ERROR' || e.type === 'BUTLER_FAILED')) break; // 실패 뒤의 효과는 실행하지 않는다
    }
    this.queue.unshift(...produced);
  }

  async run(initial: WalterEvent[] = []): Promise<number> {
    this.queue.push(...initial);
    for (;;) {
      if (this.effects.halted !== null) return this.effects.halted;
      const event = this.queue.shift();
      if (event) {
        await this.dispatch(event);
        continue;
      }
      const state = this.state;
      if (!state) throw new Error('엔진에 목표 상태가 없습니다');
      if (state.phase === 'DONE' || state.phase === 'BLOCKED' || state.phase === 'AWAITING_OWNER') return exitCodeFor(state);
      if (state.phase === 'RUNNING') {
        await this.pollRunning(state);
        continue;
      }
      throw new Error(`엔진이 멈췄습니다: ${state.phase} 단계에서 기다릴 이벤트가 없습니다`);
    }
  }

  /** RUNNING에서 다음 이벤트 하나를 만든다: 주인 입력 → TICK → (poll 간격 대기 후) 진행 또는 종료. */
  private async pollRunning(state: GoalState): Promise<void> {
    const handle = this.effects.handle;
    const run = state.currentRun;
    if (!handle || !run) throw new Error('RUNNING인데 수행원 핸들이 없습니다 (walter resume으로 다시 띄우세요)');
    const at = (): string => this.effects.now();

    const inbox = this.deps.store.readInbox(state.goalId, state.inboxCursor)[0];
    if (inbox) {
      this.queue.push(inbox.kind === 'abort'
        ? { type: 'OWNER_ABORT', at: at(), reason: inbox.text }
        : { type: 'OWNER_STEER', at: at(), text: inbox.text });
      return;
    }
    if (this.tickDue) {
      this.tickDue = false;
      this.queue.push({ type: 'TICK', at: at() });
      return;
    }
    const finished = await Promise.race([
      handle.waitDone(),
      this.deps.clock.sleep(state.limits.pollIntervalMs).then(() => null),
    ]);
    const seen = this.effects.absorb(handle, state);
    if (finished) {
      this.effects.saveTranscript(state.goalId, run.runId);
      this.queue.push({ type: 'WORKER_FINISHED', at: at(), runId: run.runId, result: finished });
      return;
    }
    this.queue.push({ type: 'WORKER_PROGRESS', at: at(), runId: run.runId, ...seen });
    this.tickDue = true;
  }
}
