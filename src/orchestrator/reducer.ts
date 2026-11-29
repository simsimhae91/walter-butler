// 순수 상태 머신. reduce(state, event) → { state, effects }
// 입출력·시계·난수·환경 접근이 없다. 시간은 이벤트의 at으로만 들어온다(§3-7, §7).
import type {
  ArbitrationRuling, ButlerId, ButlerPurpose, ButlerReport, CompletedMilestone, Effect, GoalState,
  Milestone, MonitorDecision, OwnerAction, OwnerQuestion, Phase, RedteamReport, ReduceResult,
  WalterEvent, WorkerOrder,
} from '../types.js';
import { DEFAULT_LIMITS } from '../types.js';
import { questionIdFor, runIdFor } from '../util/ids.js';

export class IllegalTransitionError extends Error {
  constructor(public readonly phase: Phase | null, public readonly eventType: string, detail = '') {
    super(`허용되지 않는 전이: ${phase ?? '(없음)'} + ${eventType}${detail ? ` — ${detail}` : ''}`);
    this.name = 'IllegalTransitionError';
  }
}

type Stop = 'abort' | 'owner' | 'budget' | 'done';
type OptionSpec = [label: string, consequence: string, action: OwnerAction];

const illegal = (state: GoalState | null, event: WalterEvent, detail = ''): never => {
  throw new IllegalTransitionError(state?.phase ?? null, event.type, detail);
};

const butler = (role: ButlerId, purpose: ButlerPurpose): Effect => ({ kind: 'invokeButler', role, purpose });
const stopWorker = (reason: Stop): Effect => ({ kind: 'stopWorker', reason });

/** 엔진이 직접 만드는 질문. 선택지마다 상태 머신이 갈 곳(action)이 붙는다. */
function engineQuestion(
  kind: OwnerQuestion['kind'], question: string, why: string, options: OptionSpec[], evidence: string[],
  defaultOptionId: string | null = null,
): OwnerQuestion {
  return {
    id: '', kind, question, why, evidence, defaultOptionId,
    options: options.map(([label, consequence, action], index) => ({ id: String(index + 1), label, consequence, action })),
  };
}

function currentMilestone(state: GoalState): Milestone {
  const milestone = state.plan?.milestones[state.milestoneIndex];
  if (!milestone) throw new IllegalTransitionError(state.phase, 'startWorker', `마일스톤 ${state.milestoneIndex + 1}번이 계획에 없음`);
  return milestone;
}

function norm(text: string): string {
  return text.toLowerCase().replace(/[\s\d.,:;!?'"`()[\]{}<>\-_/\\]+/g, '');
}

// ── 공통 전이 조각 ────────────────────────────────────

/** 수행원을 띄운다. 실행 id는 seq에서 정해지므로 재생해도 같다. */
function launch(state: GoalState, reason: WorkerOrder['reason'], before: Effect[] = []): ReduceResult {
  const milestone = currentMilestone(state);
  const runId = runIdFor(state.seq, milestone.id, reason);
  return {
    state: {
      ...state,
      phase: 'RUNNING',
      currentRun: { runId, worker: milestone.worker, milestoneId: milestone.id, reason },
      runStarted: false, pendingReason: null,
      stallCount: 0, monitorRounds: 0, lastFilesTouched: 0, lastErrorSignature: null,
      lastProgressAt: null, runStartedAt: state.updatedAt,
      pendingQuestion: null, questionQueue: [], resumeTo: null, resumeEffect: null, blockedReason: null,
    },
    effects: [...before, { kind: 'startWorker', milestoneId: milestone.id, reason, runId }],
  };
}

/** 마일스톤을 새로 시작한다. 시도 1회차, 마일스톤 단위 카운터는 0으로. */
function beginMilestone(state: GoalState, index: number, before: Effect[] = []): ReduceResult {
  return launch({
    ...state, milestoneIndex: index, attempt: 1, gateRejects: 0, steers: 0, aborts: 0,
    steerMessages: [], monitor: null, postRedteam: null, ruling: null, gate: null,
  }, 'work', before);
}

/** 같은 마일스톤을 고쳐서 다시 맡긴다(재작업·수정). 시도 상한을 넘으면 주인에게 묻는다. */
function again(state: GoalState, reason: 'rework' | 'fix'): ReduceResult {
  if (state.attempt < state.limits.maxAttempts) return launch({ ...state, attempt: state.attempt + 1 }, reason);
  const milestone = currentMilestone(state);
  return ask(state, [engineQuestion(
    'gate',
    `${milestone.id} "${milestone.title}"을 ${state.attempt}번 시도했습니다(상한 ${state.limits.maxAttempts}회). 어떻게 할까요?`,
    '같은 일을 상한 넘게 반복하려면 주인의 승인이 필요합니다.',
    [
      ['한 번 더 맡긴다', '같은 지시로 1회 더 시도합니다. 시간이 더 듭니다.', reason],
      // 문지기가 방금 반려한 결과를 다시 검수시키는 것은 뜻이 없다: 그때는 받아들일지를 묻는다
      reason === 'rework'
        ? ['지금 결과를 받아들인다', '반려 사유가 남은 채로 이 마일스톤을 닫습니다. 리포트에 "주인 수용"으로 적힙니다.', 'accept']
        : ['지금 결과로 검수한다', '더 고치지 않고 문지기에게 넘깁니다. 반려될 수 있습니다.', 'toGate'],
      ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
    ],
    [`시도 ${state.attempt}/${state.limits.maxAttempts}`, `반려 ${state.gateRejects}회`],
  )], state.phase, null);
}

/** 질문을 올린다. 여러 개면 한 번에 올리고, 답이 다 모이면 route가 이어 간다. */
function ask(state: GoalState, questions: OwnerQuestion[], resumeTo: Phase, resumeEffect: Effect | null, before: Effect[] = []): ReduceResult {
  const stamped = questions.map((question, index) => ({ ...question, id: questionIdFor(state.goalId, state.seq, index) }));
  const [first, ...rest] = stamped;
  if (!first) throw new IllegalTransitionError(state.phase, 'askOwner', '질문이 비어 있음');
  return {
    state: {
      ...state, phase: 'AWAITING_OWNER', pendingQuestion: first, questionQueue: rest,
      questionLog: [...state.questionLog, ...stamped], resumeTo, resumeEffect, currentRun: null,
    },
    effects: [...before, ...stamped.map((question): Effect => ({ kind: 'askOwner', question, resumeTo, resumeEffect }))],
  };
}

function block(state: GoalState, from: Phase, reason: string): ReduceResult {
  const keep = from === 'BLOCKED' || from === 'AWAITING_OWNER' || from === 'DONE';
  const effects: Effect[] = state.currentRun ? [stopWorker('abort')] : [];
  // 한 번도 뜨지 못한 실행이었다면, 다시 낼 때 '재시도'가 아니라 원래 사유로 낸다
  const pendingReason = state.currentRun && !state.runStarted ? state.currentRun.reason ?? null : null;
  return {
    state: {
      ...state, phase: 'BLOCKED', blockedReason: reason, resumeTo: keep ? state.resumeTo : from, resumeEffect: null,
      pendingQuestion: null, questionQueue: [], currentRun: null, pendingReason,
    },
    effects: [...effects, { kind: 'writeReport', scope: 'blocked' }, { kind: 'finish', code: 4 }],
  };
}

/** 그 단계에 들어설 때 내는 효과. 재개(resume)와 주인 답변 뒤 복귀가 같이 쓴다. */
function enter(state: GoalState, phase: Phase): ReduceResult {
  const at = (effect: Effect): ReduceResult => ({ state: { ...state, phase }, effects: [effect] });
  switch (phase) {
    case 'INTAKE': return at(butler('intent', 'brief'));
    case 'PLAN': return at(butler('strategy', state.plan ? 'replan' : 'plan'));
    case 'PRE_REDTEAM': return at(butler('redteam', 'pre'));
    case 'ARBITRATE_PRE': return at(butler('arbiter', 'pre'));
    case 'RUNNING': return launch(state, state.pendingReason ?? 'retry');
    case 'POST_REDTEAM': return at(butler('redteam', 'post'));
    case 'ARBITRATE_POST': return at(butler('arbiter', 'post'));
    case 'GATE': return at(butler('gate', 'milestone'));
    case 'RETRO': return at(butler('retro', state.retro ? 'feedback' : 'retro'));
    default: throw new IllegalTransitionError(phase, 'OWNER_RESUME', '이어갈 수 없는 단계');
  }
}

type ReportOf<K extends ButlerReport['role']> = Extract<ButlerReport, { role: K }>['report'];

function report<K extends ButlerReport['role']>(state: GoalState, event: WalterEvent, role: K, purpose?: ButlerPurpose): ReportOf<K> {
  if (event.type !== 'BUTLER_REPORTED' || event.payload.role !== role) return illegal(state, event, `${role} 보고를 기다리는 중`);
  if (purpose && event.purpose !== purpose) return illegal(state, event, `목적 ${purpose}가 아님(${event.purpose})`);
  return event.payload.report as unknown as ReportOf<K>;
}

/** 레드팀 지적을 기억해 두고, 같은 지적이 다시 나왔는지 센다(같은 충돌 2회 → 주인에게). */
function noteConflict(state: GoalState, stage: 'pre' | 'post', redteam: RedteamReport): GoalState {
  const scope = stage === 'post' ? `post:${state.plan?.milestones[state.milestoneIndex]?.id ?? ''}` : 'pre';
  const keys = redteam.findings.map((finding) => `${scope}:${norm(finding.claim)}`);
  const repeated = keys.some((key) => state.conflictKeys.includes(key));
  return {
    ...state,
    conflictKeys: [...state.conflictKeys, ...keys.filter((key) => !state.conflictKeys.includes(key))],
    conflictRepeats: repeated ? state.conflictRepeats + 1 : 0,
  };
}

function withChanges(state: GoalState, ruling: ArbitrationRuling): GoalState {
  if (!state.plan) return state;
  const merged = [...(state.plan.changes ?? []), ...ruling.changes.filter((change) => !(state.plan?.changes ?? []).includes(change))];
  return { ...state, plan: { ...state.plan, changes: merged } };
}

function revise(state: GoalState, stage: 'pre' | 'post'): ReduceResult {
  if (state.planRevisions < state.limits.maxPlanRevisions) {
    return { state: { ...state, phase: 'PLAN', planRevisions: state.planRevisions + 1 }, effects: [butler('strategy', 'replan')] };
  }
  const keep: OptionSpec = stage === 'pre'
    ? ['지금 계획으로 착수한다', '레드팀 지적이 남은 채로 시작합니다. 재작업이 생길 수 있습니다.', 'start']
    : ['지금 결과로 검수한다', '계획을 바꾸지 않고 문지기에게 넘깁니다. 반려될 수 있습니다.', 'toGate'];
  return ask(state, [engineQuestion(
    'arbiter',
    `재계획을 ${state.planRevisions}번 했는데도 계획을 다시 짜라는 판정이 나왔습니다(상한 ${state.limits.maxPlanRevisions}회). 어떻게 할까요?`,
    '재계획 상한은 주인만 넘길 수 있습니다.',
    [keep, ['한 번 더 재계획한다', '2번 집사가 계획을 다시 짭니다. 시간이 더 듭니다.', 'replan'], ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop']],
    [`재계획 ${state.planRevisions}/${state.limits.maxPlanRevisions}`, `중재 근거: ${state.ruling?.basis ?? '없음'}`],
  )], state.phase, null);
}

function record(state: GoalState, acceptedByOwner: boolean): CompletedMilestone {
  const milestone = currentMilestone(state);
  return {
    milestoneId: milestone.id, title: milestone.title, worker: milestone.worker,
    runId: state.lastRun?.runId ?? null, attempt: state.attempt,
    commits: state.lastResult?.commits ?? [], filesTouched: state.lastResult?.filesTouched ?? [],
    gate: state.gate, acceptedByOwner, at: state.updatedAt,
  };
}

/** 마일스톤 통과 뒤: 다음 마일스톤으로 가거나, 마지막이면 회고로. */
function advance(state: GoalState, acceptedByOwner: boolean): ReduceResult {
  const done: GoalState = { ...state, completed: [...state.completed, record(state, acceptedByOwner)] };
  const nextIndex = state.milestoneIndex + 1;
  if (state.plan && nextIndex < state.plan.milestones.length) {
    return beginMilestone(done, nextIndex, [{ kind: 'writeReport', scope: 'milestone' }]);
  }
  return {
    state: { ...done, phase: 'RETRO', pendingQuestion: null, questionQueue: [], resumeTo: null, resumeEffect: null },
    effects: [{ kind: 'writeReport', scope: 'final' }, butler('retro', 'retro')],
  };
}

// ── 단계별 처리 ───────────────────────────────────────

function created(event: Extract<WalterEvent, { type: 'GOAL_CREATED' }>): ReduceResult {
  const state: GoalState = {
    goalId: event.goalId, seq: 1, phase: 'INTAKE', request: event.request,
    repoPath: event.repoPath, workdir: event.workdir, branch: event.branch,
    limits: { ...DEFAULT_LIMITS, ...event.limits },
    brief: null, plan: null, preRedteam: null, postRedteam: null, gate: null, ruling: null, monitor: null,
    milestoneIndex: 0, attempt: 0, gateRejects: 0, steers: 0, aborts: 0, planRevisions: 0,
    monitorRounds: 0, stallCount: 0,
    startedAt: event.at, updatedAt: event.at, lastProgressAt: null,
    currentRun: null, pendingQuestion: null, resumeTo: null, resumeEffect: null, ownerAnswers: [],
    blockedReason: null,
    profilePath: `${event.repoPath}/.walter/owner-profile.md`,
    reportPath: `${event.repoPath}/.walter/goals/${event.goalId}/REPORT.md`,
    workers: event.workers ?? ['sz', 'claude', 'codex'],
    butlerBackend: event.backend ?? 'claude',
    dryRun: event.dryRun ?? false,
    attachments: event.attachments ?? [],
    completed: [], lastRun: null, lastResult: null, retro: null, steerMessages: [], ownerSteers: [], ownerFeedback: [],
    questionQueue: [], questionLog: [], conflictKeys: [], conflictRepeats: 0,
    lastFilesTouched: 0, lastErrorSignature: null, inboxCursor: 0,
    budgetStartedAt: event.at, runStartedAt: null, runStarted: false, pendingReason: null,
  };
  return { state, effects: [butler('intent', 'brief')] };
}

function intake(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'INTAKE');
  const brief = report(state, event, 'intent');
  const answered = state.questionLog.filter((q) => q.kind === 'brief' && state.ownerAnswers.some((a) => a.questionId === q.id)).length;
  const room = state.limits.maxBriefQuestions - answered;
  if (brief.openQuestions.length > 0 && room > 0) {
    const questions = brief.openQuestions.slice(0, room).map((q): OwnerQuestion => ({ ...q, kind: 'brief' }));
    return ask({ ...state, brief }, questions, 'INTAKE', butler('intent', 'brief'));
  }
  // 질문 한도를 다 썼는데 또 물으면, 묻지 않고 가정으로 적어 둔 채 진행한다(질문으로 도망가지 않는다).
  const leftover = brief.openQuestions.map((q) => {
    const fallback = q.options.find((o) => o.id === q.defaultOptionId)?.label ?? '기본값 없음';
    return `미확인(질문 한도 ${state.limits.maxBriefQuestions}개 초과): ${q.question} → ${fallback}`;
  });
  return {
    state: { ...state, phase: 'PLAN', brief: { ...brief, openQuestions: [], assumptions: [...brief.assumptions, ...leftover] } },
    effects: [butler('strategy', 'plan')],
  };
}

function plan(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'PLAN');
  const next = report(state, event, 'strategy');
  return {
    state: { ...state, phase: 'PRE_REDTEAM', plan: { ...next, changes: next.changes ?? [] }, milestoneIndex: 0, preRedteam: null },
    effects: [butler('redteam', 'pre')],
  };
}

function preRedteam(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'PRE_REDTEAM');
  const redteam = report(state, event, 'redteam', 'pre');
  const next = { ...state, preRedteam: redteam };
  if (redteam.verdict === 'PASS') return beginMilestone(next, state.milestoneIndex);
  return { state: { ...noteConflict(next, 'pre', redteam), phase: 'ARBITRATE_PRE' }, effects: [butler('arbiter', 'pre')] };
}

function arbitratePre(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'ARBITRATE_PRE');
  const ruling = report(state, event, 'arbiter', 'pre');
  const next = { ...state, ruling };
  switch (ruling.ruling) {
    case 'PROCEED': return beginMilestone(next, state.milestoneIndex);
    case 'PROCEED_WITH_CHANGES': return beginMilestone(withChanges(next, ruling), state.milestoneIndex);
    case 'REVISE_PLAN': return revise(next, 'pre');
    case 'ASK_OWNER':
      if (!ruling.question) return illegal(state, event, 'ASK_OWNER인데 질문이 없음');
      return ask(next, [ruling.question], 'ARBITRATE_PRE', null);
    case 'STOP': return block(next, 'ARBITRATE_PRE', `5번 집사가 중단을 판정했습니다: ${ruling.basis}`);
    default: return illegal(state, event, `착수 전에는 ${ruling.ruling}를 낼 수 없음`);
  }
}

function monitorReport(state: GoalState, event: WalterEvent, decision: MonitorDecision): ReduceResult {
  const stallReset = event.type === 'BUTLER_REPORTED' && event.purpose === 'stall' ? 0 : state.stallCount;
  const next: GoalState = { ...state, monitor: decision, stallCount: stallReset };
  const milestone = currentMilestone(state);
  switch (decision.action) {
    case 'KEEP':
      return { state: next, effects: [] };
    case 'STEER': {
      const message = decision.steerMessage;
      if (!message) return illegal(state, event, 'STEER인데 steerMessage가 없음');
      if (state.steers < state.limits.maxSteersPerMilestone) {
        return {
          state: { ...next, steers: state.steers + 1, steerMessages: [...state.steerMessages, message] },
          effects: [{ kind: 'steerWorker', message }],
        };
      }
      // 카드가 "새 지시를 넣어 다시 띄운다"고 약속하므로, 그 지시는 지금 적어 둔다(다음 지시서에 들어간다)
      return ask({ ...next, steerMessages: [...state.steerMessages, message] }, [engineQuestion(
        'monitor',
        `${milestone.id}에서 궤도 수정 지시를 ${state.steers}번 했는데 또 어긋났습니다. 계속 지시할까요?`,
        '지시 상한을 넘기려면 주인의 승인이 필요합니다. 수행원은 멈춰 두었습니다.',
        [
          ['한 번 더 지시하고 이어 간다', `새 지시("${message}")를 넣어 수행원을 다시 띄웁니다.`, 'retry'],
          ['재계획한다', '2번 집사가 마일스톤을 다시 나눕니다. 지금까지의 커밋은 남습니다.', 'replan'],
          ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
        ],
        [`지시 ${state.steers}/${state.limits.maxSteersPerMilestone}`, decision.reason, ...decision.evidence],
      )], 'RUNNING', null, [stopWorker('owner')]);
    }
    case 'ABORT':
      if (state.aborts < state.limits.maxAbortsPerMilestone) {
        return launch({ ...next, aborts: state.aborts + 1 }, 'retry', [stopWorker('abort')]);
      }
      return ask(next, [engineQuestion(
        'monitor',
        `${milestone.id}를 ${state.aborts}번 중단하고 다시 맡겼는데 또 멈췄습니다. 방향을 바꿀까요?`,
        '같은 지시로는 진전이 없습니다. 중단 상한을 넘기려면 주인의 승인이 필요합니다.',
        [
          ['재계획한다', '2번 집사가 다른 방법으로 계획을 다시 짭니다.', 'replan'],
          ['같은 지시로 한 번 더', '다시 맡깁니다. 같은 자리에서 또 멈출 수 있습니다.', 'retry'],
          ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
        ],
        [`중단 ${state.aborts}/${state.limits.maxAbortsPerMilestone}`, decision.reason, ...decision.evidence],
      )], 'RUNNING', null, [stopWorker('abort')]);
    case 'ESCALATE':
      return ask(next, [engineQuestion(
        'monitor',
        `${milestone.id} 진행 중 위험 신호를 보고 수행원을 멈췄습니다: ${decision.reason}`,
        '되돌릴 수 없는 일일 수 있어 주인의 확인 없이는 이어 가지 않습니다.',
        [
          ['확인했다, 이어서 진행', '같은 마일스톤을 다시 맡깁니다. 위험 신호가 실제라면 손실이 생길 수 있습니다.', 'retry'],
          ['재계획한다', '위험한 부분을 빼고 계획을 다시 짭니다.', 'replan'],
          ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
        ],
        decision.evidence,
      )], 'RUNNING', null, [stopWorker('owner')]);
    default:
      return illegal(state, event, '모르는 관제 판정');
  }
}

function running(state: GoalState, event: WalterEvent): ReduceResult {
  const milestone = currentMilestone(state);
  switch (event.type) {
    case 'OWNER_RESUME': {
      // 엔진이 죽었다 살아났다. 수행원이 뜬 적이 있으면 재시도, 정해지기만 하고 아직 못 띄웠으면 같은 실행을 그대로 다시 낸다.
      const run = state.currentRun;
      if (run && !state.runStarted) {
        return { state, effects: [{ kind: 'startWorker', milestoneId: run.milestoneId, reason: run.reason ?? 'work', runId: run.runId }] };
      }
      return launch(state, 'retry');
    }
    case 'WORKER_STARTED':
      if (event.runId !== state.currentRun?.runId) return illegal(state, event, `지금 실행(${state.currentRun?.runId ?? '없음'})이 아님`);
      return { state: { ...state, runStarted: true }, effects: [] };
    case 'WORKER_PROGRESS': {
      if (event.runId !== state.currentRun?.runId) return illegal(state, event, `지금 실행(${state.currentRun?.runId ?? '없음'})의 보고가 아님`);
      const progressed = event.newCommits > 0 || event.newLines > 0 || event.filesTouched > state.lastFilesTouched;
      const alarm = event.errorSignature !== null
        && event.errorRepeats >= state.limits.errorRepeatThreshold
        && event.errorSignature !== state.lastErrorSignature;
      const seen: GoalState = {
        ...state, lastFilesTouched: event.filesTouched, runStarted: true,
        lastErrorSignature: alarm ? event.errorSignature : state.lastErrorSignature,
      };
      if (progressed) {
        const rounds = state.monitorRounds + 1;
        const due = rounds % state.limits.monitorEveryPolls === 0;
        return {
          state: { ...seen, monitorRounds: rounds, stallCount: 0, lastProgressAt: event.at },
          effects: due || alarm ? [butler('monitor', 'tick')] : [],
        };
      }
      const stall = state.stallCount + 1;
      const stalled = stall >= state.limits.stallPolls;
      return {
        state: { ...seen, stallCount: stall },
        effects: stalled ? [butler('monitor', 'stall')] : alarm ? [butler('monitor', 'tick')] : [],
      };
    }
    case 'TICK': {
      const elapsed = Date.parse(event.at) - Date.parse(state.budgetStartedAt);
      if (elapsed <= state.limits.maxWallClockMs) return { state, effects: [] };
      const extra = Math.round(state.limits.maxWallClockMs / 4);
      return ask(state, [engineQuestion(
        'budget',
        `전체 시간 상한 ${Math.round(state.limits.maxWallClockMs / 60000)}분을 넘겼습니다(${milestone.id} 진행 중). 시간을 더 줄까요?`,
        '시간 상한은 주인만 늘릴 수 있습니다. 수행원은 멈춰 두었습니다.',
        [
          [`${Math.round(extra / 60000)}분 더 준다`, '같은 마일스톤을 이어서 맡깁니다.', 'extend'],
          ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
        ],
        [`경과 ${Math.round(elapsed / 60000)}분`, `완료한 마일스톤 ${state.completed.length}개`],
      )], 'RUNNING', null, [stopWorker('budget')]);
    }
    case 'BUTLER_REPORTED':
      return monitorReport(state, event, report(state, event, 'monitor'));
    case 'OWNER_STEER':
      return {
        state: {
          ...state, inboxCursor: state.inboxCursor + 1, steerMessages: [...state.steerMessages, event.text],
          // 3번 집사의 궤도 수정과 달리 주인의 말은 이 마일스톤에서 끝나지 않는다: 목표가 끝날 때까지 들고 간다
          ownerSteers: [...(state.ownerSteers ?? []), { at: event.at, milestoneId: milestone.id, text: event.text }],
        },
        effects: [{ kind: 'steerWorker', message: event.text }],
      };
    case 'OWNER_ABORT':
      return ask({ ...state, inboxCursor: state.inboxCursor + 1 }, [engineQuestion(
        'monitor',
        `중단 요청을 받아 ${milestone.id} 수행원을 멈췄습니다. 정말 중단할까요?`,
        '중단하면 이 목표는 여기서 끝납니다. 커밋된 작업은 남습니다.',
        [
          ['중단한다', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
          ['다시 이어 간다', '같은 마일스톤을 다시 맡깁니다.', 'retry'],
        ],
        [`주인 입력: ${event.reason}`],
        '1',
      )], 'RUNNING', null, [stopWorker('owner')]);
    case 'WORKER_FINISHED':
      if (event.runId !== state.currentRun?.runId) return illegal(state, event, `지금 실행(${state.currentRun?.runId ?? '없음'})의 종료가 아님`);
    {
      const finishedState: GoalState = { ...state, phase: 'POST_REDTEAM', lastRun: state.currentRun, lastResult: event.result, currentRun: null, postRedteam: null };
      const denied = event.result.permissionDenials ?? [];
      if (denied.length > 0 && !event.result.aborted && event.result.commits.length === 0) {
        // 권한에 막혀 아무것도 남기지 못했다. 레드팀·재계획을 돌려 봐야 같은 자리에서 또 막힌다: 바로 주인에게 묻는다.
        const example = milestone.worker === 'codex' ? '`--sandbox workspace-write`' : '`--permission-mode auto`';
        return ask(finishedState, [engineQuestion(
          'permission',
          `${milestone.id} 수행원(${milestone.worker})이 권한에 막혀 명령 ${denied.length}개를 실행하지 못했고 커밋도 남기지 못했습니다. 어떻게 할까요?`,
          '수행원의 권한을 어디까지 열지는 주인이 정합니다. walter는 권한 설정을 스스로 바꾸지 않습니다.',
          [
            ['권한을 고친 뒤 다시 맡긴다', `먼저 ${state.repoPath}/.walter/config.json의 adapters.${milestone.worker}.extraArgs를 고친 다음 고르세요(예: ${example}). 같은 마일스톤을 다시 맡깁니다.`, 'retry'],
            ['막힌 채로 검증에 넘긴다', '레드팀과 문지기가 지금 결과를 봅니다. 검증·커밋이 빠져 있어 반려될 가능성이 큽니다.', 'resume'],
            ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
          ],
          denied.slice(0, 5),
        )], 'POST_REDTEAM', null);
      }
      return { state: finishedState, effects: [butler('redteam', 'post')] };
    }
    case 'WORKER_ERROR':
      return block(state, 'RUNNING', `수행원 ${event.worker}를 띄우지 못했습니다: ${event.detail}`);
    case 'LOG_TRUNCATED':
      return ask(state, [engineQuestion(
        'recovery',
        `이벤트 로그가 잘려 있어 ${milestone.id}의 마지막 상태를 확신할 수 없습니다. 어떻게 할까요?`,
        '추측으로 이어 가면 이미 한 일을 덮어쓰거나 빠뜨릴 수 있습니다.',
        [
          ['이 마일스톤을 다시 실행한다', '수행원을 새로 띄웁니다. 이미 커밋된 작업은 그대로 남아 있습니다.', 'retry'],
          ['중단', '지금 상태 그대로 멈춥니다.', 'stop'],
        ],
        [event.detail],
      )], 'RUNNING', null);
    default:
      return illegal(state, event);
  }
}

function postRedteam(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'POST_REDTEAM');
  const redteam = report(state, event, 'redteam', 'post');
  const next = { ...state, postRedteam: redteam };
  if (redteam.verdict === 'PASS') return { state: { ...next, phase: 'GATE' }, effects: [butler('gate', 'milestone')] };
  return { state: { ...noteConflict(next, 'post', redteam), phase: 'ARBITRATE_POST' }, effects: [butler('arbiter', 'post')] };
}

function arbitratePost(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'ARBITRATE_POST');
  const ruling = report(state, event, 'arbiter', 'post');
  const next = { ...state, ruling };
  const toGate = (from: GoalState): ReduceResult => ({ state: { ...from, phase: 'GATE' }, effects: [butler('gate', 'milestone')] });
  switch (ruling.ruling) {
    case 'PROCEED': return toGate(next);
    case 'PROCEED_WITH_CHANGES': return toGate(withChanges(next, ruling));
    case 'ORDER_FIX': return again(next, 'fix');
    case 'REVISE_PLAN': return revise(next, 'post');
    case 'ASK_OWNER':
      if (!ruling.question) return illegal(state, event, 'ASK_OWNER인데 질문이 없음');
      return ask(next, [ruling.question], 'ARBITRATE_POST', null);
    case 'STOP': return block(next, 'ARBITRATE_POST', `5번 집사가 중단을 판정했습니다: ${ruling.basis}`);
    default: return illegal(state, event, '모르는 중재 판정');
  }
}

function gate(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'GATE');
  const verdict = report(state, event, 'gate', 'milestone');
  const next = { ...state, gate: verdict };
  if (verdict.verdict === 'PASS') return advance(next, false);
  if (state.gateRejects < state.limits.maxGateRejects) return again({ ...next, gateRejects: state.gateRejects + 1 }, 'rework');
  const milestone = currentMilestone(state);
  return ask(next, [engineQuestion(
    'gate',
    `${milestone.id} "${milestone.title}"이 문지기에게 ${state.gateRejects + 1}번 반려됐습니다(상한 ${state.limits.maxGateRejects}회). 어떻게 할까요?`,
    '반려 상한을 넘겨 다시 맡기거나, 기준에 못 미친 결과를 받아들이는 것은 주인만 정할 수 있습니다.',
    [
      ['한 번 더 재작업시킨다', '반려 사유를 붙여 다시 맡깁니다.', 'rework'],
      ['지금 결과를 받아들인다', '아래 빠진 것이 남은 채로 이 마일스톤을 닫습니다. 리포트에 "주인 수용"으로 적힙니다.', 'accept'],
      ['중단', '지금까지의 산출물만 남기고 멈춥니다.', 'stop'],
    ],
    verdict.missing.length > 0 ? verdict.missing : ['문지기가 빠진 것 목록을 남기지 않음'],
  )], 'GATE', null);
}

function retro(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type === 'OWNER_RESUME') return enter(state, 'RETRO');
  const latest = report(state, event, 'retro');
  // 피드백으로 다시 돈 회고는 앞선 회고의 교훈·메모를 지우지 않고 보탠다
  const merge = (before: string[], after: string[]): string[] => [...before, ...after.filter((item) => !before.includes(item))];
  const retroReport = state.retro
    ? {
      profileAdditions: [...state.retro.profileAdditions, ...latest.profileAdditions.filter((a) => !state.retro?.profileAdditions.some((b) => b.text === a.text))],
      lessons: merge(state.retro.lessons, latest.lessons),
      nextTimeNotes: merge(state.retro.nextTimeNotes, latest.nextTimeNotes),
    }
    : latest;
  return {
    state: { ...state, phase: 'DONE', retro: retroReport },
    effects: [
      { kind: 'updateProfile', additions: latest.profileAdditions },
      { kind: 'writeReport', scope: 'final' },
      { kind: 'finish', code: 0 },
    ],
  };
}

function done(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type !== 'OWNER_FEEDBACK') return illegal(state, event);
  return {
    state: { ...state, phase: 'RETRO', ownerFeedback: [...state.ownerFeedback, event.text], blockedReason: null },
    effects: [butler('retro', 'feedback')],
  };
}

/** 마지막 답까지 모였을 때, 고른 선택지가 가리키는 곳으로 보낸다. */
function route(state: GoalState, question: OwnerQuestion, choiceId: string | null, event: WalterEvent): ReduceResult {
  if (choiceId !== null && !question.options.some((option) => option.id === choiceId)) {
    return illegal(state, event, `질문 ${question.id}에 선택지 ${choiceId}가 없음`);
  }
  const chosen = question.options.find((option) => option.id === (choiceId ?? question.defaultOptionId));
  const engineAuthored = question.options.some((option) => option.action !== undefined);
  if (engineAuthored && !chosen) return illegal(state, event, `질문 ${question.id}는 선택(--choose)이 필요함`);
  const to = state.resumeTo;
  if (!to) return illegal(state, event, '돌아갈 단계가 기록되어 있지 않음');
  const resumeEffect = state.resumeEffect;
  const base: GoalState = { ...state, pendingQuestion: null, questionQueue: [], resumeTo: null, resumeEffect: null };
  switch (chosen?.action ?? 'resume') {
    case 'resume': {
      const back: GoalState = { ...base, phase: to, conflictRepeats: 0 };
      if (resumeEffect?.kind === 'startWorker') return launch(back, resumeEffect.reason);
      if (resumeEffect?.kind === 'invokeButler') return { state: back, effects: [resumeEffect] };
      return enter(back, to);
    }
    case 'start': return beginMilestone(base, base.milestoneIndex);
    // "한 번 더"는 지금 이 한 번의 실행이다. 카운터는 건드리지 않으므로, 또 상한에 걸리면 또 묻는다.
    case 'retry': return launch(base, 'retry');
    case 'rework': return launch({ ...base, attempt: base.attempt + 1 }, 'rework');
    case 'fix': return launch({ ...base, attempt: base.attempt + 1 }, 'fix');
    case 'replan': return { state: { ...base, phase: 'PLAN' }, effects: [butler('strategy', 'replan')] };
    case 'toGate': return { state: { ...base, phase: 'GATE' }, effects: [butler('gate', 'milestone')] };
    case 'accept': return advance(base, true);
    case 'extend': {
      const extra = Math.round(base.limits.maxWallClockMs / 4);
      return launch({ ...base, limits: { ...base.limits, maxWallClockMs: base.limits.maxWallClockMs + extra } }, 'retry');
    }
    case 'stop': return block(base, to, `주인 결정으로 중단: ${question.question}`);
    default: return illegal(state, event, '모르는 선택 동작');
  }
}

function awaitingOwner(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type !== 'OWNER_ANSWERED') return illegal(state, event, '주인 답변을 기다리는 중');
  const open = [...(state.pendingQuestion ? [state.pendingQuestion] : []), ...state.questionQueue];
  const question = open.find((q) => q.id === event.questionId);
  if (!question) return illegal(state, event, `열린 질문이 아님: ${event.questionId}`);
  const answered: GoalState = {
    ...state,
    ownerAnswers: [...state.ownerAnswers, { questionId: event.questionId, choiceId: event.choiceId, note: event.note, at: event.at }],
  };
  const [next, ...later] = open.filter((q) => q.id !== question.id);
  if (next) return { state: { ...answered, pendingQuestion: next, questionQueue: later }, effects: [] };
  return route(answered, question, event.choiceId, event);
}

function blocked(state: GoalState, event: WalterEvent): ReduceResult {
  if (event.type !== 'OWNER_RESUME') return illegal(state, event);
  if (!state.resumeTo) return illegal(state, event, '이어갈 단계가 기록되어 있지 않음');
  return enter({ ...state, blockedReason: null, resumeTo: null, resumeEffect: null }, state.resumeTo);
}

// ── 진입점 ────────────────────────────────────────────

export function reduce(state: GoalState | null, event: WalterEvent): ReduceResult {
  if (state === null) {
    if (event.type !== 'GOAL_CREATED') return illegal(null, event, '목표가 아직 없음');
    return created(event);
  }
  if (event.type === 'GOAL_CREATED') return illegal(state, event, '목표가 이미 있음');

  // 주인을 기다린 시간은 시간 상한에서 뺀다(기준점을 그만큼 뒤로 민다).
  const waited = event.type === 'OWNER_RESUME' || event.type === 'OWNER_ANSWERED'
    ? Math.max(0, Date.parse(event.at) - Date.parse(state.updatedAt))
    : 0;
  const next: GoalState = {
    ...state, seq: state.seq + 1, updatedAt: event.at,
    budgetStartedAt: waited > 0 ? new Date(Date.parse(state.budgetStartedAt) + waited).toISOString() : state.budgetStartedAt,
  };

  if (event.type === 'BUTLER_FAILED') {
    if (state.phase === 'DONE' || state.phase === 'BLOCKED' || state.phase === 'AWAITING_OWNER') {
      return illegal(state, event, '집사를 부르고 있지 않은 단계');
    }
    const why = `${event.role} 집사(${event.purpose}) 호출 실패: ${event.error}`;
    // 이미 끝난 목표에 붙인 피드백 회고가 실패한 것이라면, 끝난 일을 BLOCKED로 뒤집지 않는다(완료 보고서도 그대로 둔다)
    if (state.phase === 'RETRO' && state.retro !== null) {
      return { state: { ...next, phase: 'DONE', blockedReason: why }, effects: [{ kind: 'finish', code: 4 }] };
    }
    return block(next, state.phase, why);
  }

  switch (state.phase) {
    case 'INTAKE': return intake(next, event);
    case 'PLAN': return plan(next, event);
    case 'PRE_REDTEAM': return preRedteam(next, event);
    case 'ARBITRATE_PRE': return arbitratePre(next, event);
    case 'RUNNING': return running(next, event);
    case 'POST_REDTEAM': return postRedteam(next, event);
    case 'ARBITRATE_POST': return arbitratePost(next, event);
    case 'GATE': return gate(next, event);
    case 'RETRO': return retro(next, event);
    case 'AWAITING_OWNER': return awaitingOwner(next, event);
    case 'BLOCKED': return blocked(next, event);
    case 'DONE': return done(next, event);
    default: return illegal(state, event);
  }
}
