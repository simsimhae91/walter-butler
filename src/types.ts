// 월터 집사 MVP — 전체 타입. 다른 파일은 여기만 import한다.
// 명세 §6을 그대로 옮기고, 구현에 필요한 필드는 "추가만" 했다(추가분은 주석 '추가').

// ── 식별자 ─────────────────────────────────────────────
export type ButlerId =
  | 'intent' | 'strategy' | 'monitor' | 'redteam' | 'arbiter' | 'gate' | 'retro';

export type WorkerId = 'sz' | 'claude' | 'codex' | 'mock';

export type Phase =
  | 'INTAKE' | 'PLAN' | 'PRE_REDTEAM' | 'ARBITRATE_PRE'
  | 'RUNNING' | 'POST_REDTEAM' | 'ARBITRATE_POST' | 'GATE'
  | 'RETRO' | 'AWAITING_OWNER' | 'BLOCKED' | 'DONE';

// ── 주인에게 묻는 것 ───────────────────────────────────
/** 추가: 엔진이 만든 질문의 선택지가 상태 머신을 어디로 보내는지. 집사가 만든 질문에는 없다(= 'resume'). */
export type OwnerAction =
  | 'resume'   // resumeTo로 돌아가 묻던 집사를 다시 부른다
  | 'start'    // 현재 계획 그대로 착수
  | 'retry'    // 현재 마일스톤 수행원을 다시 띄운다(시도 횟수 유지)
  | 'rework'   // 게이트 반려 사유로 한 번 더
  | 'fix'      // 중재 지시대로 한 번 더
  | 'replan'   // 2번 집사에게 재계획
  | 'toGate'   // 지금 결과로 게이트 진행
  | 'accept'   // 주인이 지금 결과를 받아들인다
  | 'extend'   // 시간 상한 연장 후 재개
  | 'stop';    // 중단

export interface OwnerOption {
  id: string;            // '1' | '2' ...
  label: string;         // 한 줄
  consequence: string;   // 이걸 고르면 무엇을 얻고 무엇을 포기하는지
  action?: OwnerAction;  // 추가
}

export interface OwnerQuestion {
  id: string;            // 'q-<8자>'
  kind: 'brief' | 'arbiter' | 'monitor' | 'gate' | 'budget' | 'recovery' | 'permission';
  question: string;
  why: string;           // 이걸 정하지 않으면 무엇을 못 하는지
  options: OwnerOption[];
  defaultOptionId: string | null;
  evidence: string[];    // 근거
}

// ── 1번 집사 출력 ──────────────────────────────────────
export interface DoneCriterion {
  id: string;            // 'c1' ...
  statement: string;     // 확인 가능한 문장
  howToCheck: string;    // 실행할 명령 또는 관찰 방법
}

export interface TaskBrief {
  goal: string;                 // 한 문장
  nonGoals: string[];           // 이번에 하지 않는다
  doneCriteria: DoneCriterion[];
  constraints: string[];
  assumptions: string[];        // 확인 없이 가정한 것
  openQuestions: OwnerQuestion[];
  repoPath: string;
  workdir: string;
  ownerFacingSummary: string;   // 주인이 읽을 3줄 요약
}

// ── 2번 집사 출력 ──────────────────────────────────────
export interface Milestone {
  id: string;                   // 'm1' ...
  title: string;
  worker: WorkerId;
  order: string;                // 수행원에게 그대로 넘길 지시서 본문
  doneWhen: string[];           // 이 마일스톤의 확인 가능한 완료 조건
  maxMinutes: number;           // 이 마일스톤의 시간 상한
  parallelGroup: string | null; // 이번엔 쓰지 않는다. 자리만 둔다
}

export interface DelegationPlan {
  milestones: Milestone[];
  notes: string;
  rejectedWorkers: Array<{ worker: WorkerId; reason: string }>;
  changes?: string[];           // 추가: 중재(PROCEED_WITH_CHANGES)로 덧붙은 지시
}

// ── 3번 집사 출력 ──────────────────────────────────────
export type MonitorAction = 'KEEP' | 'STEER' | 'ABORT' | 'ESCALATE';

export interface MonitorDecision {
  action: MonitorAction;
  reason: string;
  evidence: string[];
  steerMessage: string | null;  // STEER가 아니면 null
}

// ── 4번 집사 출력 ──────────────────────────────────────
export type RedteamVerdict = 'PASS' | 'WARN' | 'BLOCK';

export interface Finding {
  id: string;
  severity: 'high' | 'medium' | 'low';
  claim: string;        // 무엇이 문제인가
  evidence: string;     // 파일:줄 / 로그 / 명령 결과
  ifIgnored: string;    // 무시하면 무슨 일이 나는가
  fix: string;          // 어떻게 고치는가
}

export interface RedteamReport {
  verdict: RedteamVerdict;
  target: 'pre' | 'post';
  findings: Finding[];
  summary: string;
}

// ── 5번 집사 출력 ──────────────────────────────────────
export type Ruling =
  | 'PROCEED' | 'PROCEED_WITH_CHANGES' | 'REVISE_PLAN'
  | 'ORDER_FIX' | 'ASK_OWNER' | 'STOP';

export interface Conflict {
  between: [ButlerId, ButlerId];
  summary: string;
}

export interface ArbitrationRuling {
  ruling: Ruling;
  basis: string;               // 브리프 완료 기준 id 인용
  changes: string[];           // ORDER_FIX / PROCEED_WITH_CHANGES일 때 수행원 지시
  question: OwnerQuestion | null; // ASK_OWNER일 때
  conflicts: Conflict[];
  enforced?: string[];         // 추가: 엔진이 판정을 바꿨다면 그 사유
}

// ── 6번 집사 출력 ──────────────────────────────────────
export interface CriterionCheck {
  criterionId: string;
  met: boolean;
  evidence: string;   // 못 채웠으면 '없음'
}

export interface GateReport {
  verdict: 'PASS' | 'REJECT';
  milestoneId: string;
  checked: CriterionCheck[];
  missing: string[];
  reworkOrder: string | null;  // REJECT일 때
  ownerSummary: string;        // PASS일 때 주인용 12줄 이내
  enforced?: string[];         // 추가: 엔진 검증기가 PASS를 거부했다면 그 사유
}

// ── 7번 집사 출력 ──────────────────────────────────────
export type ProfileSection = 'taste' | 'forbidden' | 'howOwnerWorks' | 'lessons';

export interface ProfileAddition {
  section: ProfileSection;
  text: string;
  evidence: string;
}

export interface RetroReport {
  profileAdditions: ProfileAddition[];
  lessons: string[];
  nextTimeNotes: string[];
}

// ── 수행원 ────────────────────────────────────────────
export interface WorkerOrder {
  goalId: string;
  milestoneId: string;
  attempt: number;                  // 1부터
  worker: WorkerId;
  reason: 'work' | 'rework' | 'fix' | 'retry';
  prompt: string;                   // 완성된 지시서 본문
  workdir: string;
  briefPath: string;
  planPath: string;
  extraContextPaths: string[];
  maxMinutes: number;
  steerMessages: string[];          // 이미 내린 지시(중복 방지)
  runId: string;                    // 추가: 리듀서가 정한 실행 id
  runDir: string;                   // 추가: .walter/goals/<id>/runs/<runId>
}

export type WorkerEvent =
  | { kind: 'init'; at: string; sessionId: string | null }
  // from: 'tool'은 수행원이 쓴 글이 아니라 도구(명령)가 낸 출력이라는 표시다. 문지기 검증기는 이것만 인용으로 센다
  | { kind: 'text'; at: string; text: string; from?: 'tool' }
  | { kind: 'tool'; at: string; name: string; summary: string }
  | { kind: 'error'; at: string; message: string; from?: 'tool' }
  | { kind: 'progress'; at: string; commits: number; filesTouched: number; newLines?: number }
  | { kind: 'exit'; at: string; code: number | null; signal: string | null };

export interface WorkerResult {
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  commits: string[];
  filesTouched: string[];
  finalMessage: string;
  aborted: boolean;
  logPath: string;
  permissionDenials?: string[];     // 추가: 승인 대기로 실행되지 못한 도구 호출(예: 'Bash: node --test')
}

export interface AdapterProbe {
  available: boolean;
  version: string | null;
  detail: string;
}

export interface WorkerHandle {
  runId: string;
  worker: WorkerId;
  events(cursor: number): WorkerEvent[];   // 이미 읽은 위치 이후분
  waitDone(): Promise<WorkerResult>;
  steer(message: string): Promise<void>;
  stop(reason: 'abort' | 'owner' | 'budget' | 'done'): Promise<void>;
}

export interface WorkerAdapter {
  id: WorkerId;
  probe(): Promise<AdapterProbe>;
  start(order: WorkerOrder): Promise<WorkerHandle>;
}

// ── 상태 ──────────────────────────────────────────────
export interface Limits {
  pollIntervalMs: number;         // 기본 15000
  stallPolls: number;             // 기본 6
  monitorEveryPolls: number;      // 기본 4
  maxSteersPerMilestone: number;  // 기본 3
  maxAbortsPerMilestone: number;  // 기본 2
  maxGateRejects: number;         // 기본 3
  maxAttempts: number;            // 기본 4 (work + fix/rework 포함)
  maxPlanRevisions: number;       // 기본 2
  maxWallClockMs: number;         // 기본 4시간
  errorRepeatThreshold: number;   // 추가: 같은 오류 서명 반복 경보(§8), 기본 3
  maxBriefQuestions: number;      // 추가: 1번 집사 질문 상한(§4.1), 기본 3
}

/** 상한의 유일한 출처(§8). 테스트는 Limits를 주입해 작은 값으로 바꾼다. */
export const DEFAULT_LIMITS: Limits = {
  pollIntervalMs: 15000,
  stallPolls: 6,
  monitorEveryPolls: 4,
  maxSteersPerMilestone: 3,
  maxAbortsPerMilestone: 2,
  maxGateRejects: 3,
  maxAttempts: 4,
  maxPlanRevisions: 2,
  maxWallClockMs: 4 * 60 * 60 * 1000,
  errorRepeatThreshold: 3,
  maxBriefQuestions: 3,
};

export type ButlerBackend = 'claude' | 'codex' | 'mock';

export interface RunRef { runId: string; worker: WorkerId; milestoneId: string; reason?: WorkerOrder['reason'] }

/** 추가: 게이트를 지난 마일스톤 기록(리포트·회고·재계획 맥락용). */
export interface CompletedMilestone {
  milestoneId: string;
  title: string;
  worker: WorkerId;
  runId: string | null;
  attempt: number;
  commits: string[];
  filesTouched: string[];
  gate: GateReport | null;
  acceptedByOwner: boolean;
  at: string;
}

export interface GoalState {
  goalId: string;
  seq: number;
  phase: Phase;
  request: string;
  repoPath: string;
  workdir: string;                // 작업 트리(worktree면 그 경로)
  branch: string | null;
  limits: Limits;
  brief: TaskBrief | null;
  plan: DelegationPlan | null;
  preRedteam: RedteamReport | null;
  postRedteam: RedteamReport | null;
  gate: GateReport | null;
  ruling: ArbitrationRuling | null;
  monitor: MonitorDecision | null;
  milestoneIndex: number;
  attempt: number;
  gateRejects: number;
  steers: number;
  aborts: number;
  planRevisions: number;
  monitorRounds: number;
  stallCount: number;
  startedAt: string;
  updatedAt: string;
  lastProgressAt: string | null;
  currentRun: RunRef | null;
  pendingQuestion: OwnerQuestion | null;
  resumeTo: Phase | null;
  resumeEffect: Effect | null;
  ownerAnswers: Array<{ questionId: string; choiceId: string | null; note: string | null; at: string }>;
  blockedReason: string | null;
  profilePath: string;
  reportPath: string;
  // ── 추가 필드 ──
  workers: WorkerId[];            // --worker로 허용한 후보
  butlerBackend: ButlerBackend;
  dryRun: boolean;
  attachments: string[];          // --attach 경로(절대 경로. worktree에서 도는 수행원도 같은 파일을 읽는다)
  completed: CompletedMilestone[];
  lastRun: RunRef | null;         // 방금 끝난 실행(게이트·레드팀이 본다)
  lastResult: WorkerResult | null;
  retro: RetroReport | null;
  steerMessages: string[];        // 현재 마일스톤에 이미 내린 지시(집사+주인)
  /** 주인이 walter steer로 넣은 지시. 마일스톤이 바뀌어도 지우지 않는다(이전 스냅샷에는 없을 수 있다). */
  ownerSteers?: Array<{ at: string; milestoneId: string; text: string }>;
  ownerFeedback: string[];
  questionQueue: OwnerQuestion[]; // 같은 자리에서 함께 올린 나머지 질문
  questionLog: OwnerQuestion[];   // 지금까지 올린 질문 전부(답변 맥락용)
  conflictKeys: string[];         // 레드팀 지적 서명(같은 충돌 반복 감지)
  conflictRepeats: number;
  lastFilesTouched: number;
  lastErrorSignature: string | null;
  inboxCursor: number;            // owner-inbox.jsonl에서 소비한 줄 수
  budgetStartedAt: string;        // 주인 대기 시간을 뺀 시간 상한 기준점
  runStartedAt: string | null;
  runStarted: boolean;            // 지금 실행(currentRun)의 수행원이 실제로 떴는가
  pendingReason: WorkerOrder['reason'] | null;   // 띄우지 못하고 멈춘 실행의 사유(다시 낼 때 그대로 쓴다)
}

// ── 이벤트 / 효과 ─────────────────────────────────────
export type ButlerPurpose =
  | 'brief' | 'plan' | 'replan' | 'pre' | 'post'
  | 'tick' | 'stall' | 'budget' | 'milestone' | 'retro' | 'feedback';

export type ButlerReport =
  | { role: 'intent'; report: TaskBrief }
  | { role: 'strategy'; report: DelegationPlan }
  | { role: 'monitor'; report: MonitorDecision }
  | { role: 'redteam'; report: RedteamReport }
  | { role: 'arbiter'; report: ArbitrationRuling }
  | { role: 'gate'; report: GateReport }
  | { role: 'retro'; report: RetroReport };

export type WalterEvent =
  | { type: 'GOAL_CREATED'; at: string; goalId: string; request: string; repoPath: string; workdir: string; branch: string | null; limits: Limits;
      workers?: WorkerId[]; backend?: ButlerBackend; dryRun?: boolean; attachments?: string[] }
  | { type: 'BUTLER_REPORTED'; at: string; purpose: ButlerPurpose; payload: ButlerReport; }
  | { type: 'BUTLER_FAILED'; at: string; role: ButlerId; purpose: ButlerPurpose; error: string }
  | { type: 'OWNER_ANSWERED'; at: string; questionId: string; choiceId: string | null; note: string | null }
  | { type: 'OWNER_STEER'; at: string; text: string }
  | { type: 'OWNER_ABORT'; at: string; reason: string }
  | { type: 'OWNER_FEEDBACK'; at: string; text: string }
  | { type: 'WORKER_PROGRESS'; at: string; runId: string; newCommits: number; filesTouched: number; newLines: number; errorSignature: string | null; errorRepeats: number }
  | { type: 'WORKER_FINISHED'; at: string; runId: string; result: WorkerResult }
  | { type: 'TICK'; at: string }
  | { type: 'OWNER_RESUME'; at: string }
  // 추가: 수행원이 실제로 떴다. 이 뒤에 죽었다면 다시 낼 때는 '재시도'다.
  | { type: 'WORKER_STARTED'; at: string; runId: string }
  // 추가: 수행원을 띄우지 못했다(probe 실패·실행 예외). BUTLER_FAILED가 아니라 BLOCKED로 간다(§7.3).
  | { type: 'WORKER_ERROR'; at: string; worker: WorkerId; detail: string }
  // 추가: 복구 중 이벤트 로그 마지막 줄이 잘려 있었다(§11.2-3).
  | { type: 'LOG_TRUNCATED'; at: string; detail: string };

export type Effect =
  | { kind: 'invokeButler'; role: ButlerId; purpose: ButlerPurpose }
  | { kind: 'askOwner'; question: OwnerQuestion; resumeTo: Phase; resumeEffect: Effect | null }
  | { kind: 'startWorker'; milestoneId: string; reason: WorkerOrder['reason']; runId?: string }
  | { kind: 'steerWorker'; message: string }
  | { kind: 'stopWorker'; reason: 'abort' | 'owner' | 'budget' | 'done' }
  | { kind: 'writeReport'; scope: 'milestone' | 'final' | 'blocked' }
  | { kind: 'updateProfile'; additions: ProfileAddition[] }
  | { kind: 'finish'; code: 0 | 3 | 4 };

export interface ReduceResult {
  state: GoalState;
  effects: Effect[];
}

// ── 설정 (.walter/config.json) ─────────────────────────
export interface AdapterConfig {
  bin: string | null;        // null이면 기본 실행 파일 이름
  extraArgs: string[];       // CLI 버전 차이는 여기서 흡수한다
  model?: string | null;
  enabled?: boolean;         // sz 전용: /sz 플러그인이 있을 때만 켠다
}

export interface WalterConfig {
  butler: {
    backend: ButlerBackend; model: string | null; extraArgs: string[]; timeoutMs: number;
    systemPromptFlag?: string | null;   // 있으면 집사 시스템 프롬프트를 이 플래그로 따로 넘긴다(claude의 --system-prompt)
  };
  adapters: { claude: AdapterConfig; codex: AdapterConfig; sz: AdapterConfig };
  limits: Partial<Limits>;
}

/** events.jsonl 한 줄. effects는 감사용(재생에는 쓰지 않는다). */
export interface EventLine {
  seq: number;
  at: string;
  event: WalterEvent;
  effects?: Effect[];
}
