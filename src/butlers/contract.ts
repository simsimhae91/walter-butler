import type {
  AdapterProbe, ButlerId, ButlerPurpose, DelegationPlan, GoalState, OwnerQuestion, TaskBrief, WorkerId,
} from '../types.js';
import type { ButlerRequest, ButlerRunner } from '../runners/types.js';
import { ButlerOutputError } from '../runners/types.js';
import type { RepoSnapshot } from '../util/diff.js';
import { isRecord } from '../util/json.js';

// ── 집사에게 넘기는 맥락(엔진이 모아 프롬프트에 인라인한다) ──

export interface WorkerStatus { id: WorkerId; probe: AdapterProbe; args?: string[] }

/** 3번 집사가 보는 진행 관찰. */
export interface RunObservation {
  milestoneId: string;
  elapsedMinutes: number;
  newCommits: number;
  filesTouched: number;
  errorRepeats: number;
  stallCount: number;
  lines: string;            // 지난 관제 이후 수행원 이벤트(이미 잘라 둔 것)
  lastEvents: string;       // 관제 표시와 무관한 최근 수행원 이벤트 3개, 이벤트마다 첫 줄(무엇을 하던 중이었나)
  lastDecision: string;     // 이 실행에서 내린 직전 관제 판정(언제·왜 불렸는지 포함). 없으면 빈 문자열
  silentSeconds: number;    // 마지막 수행원 이벤트 이후 흐른 시간
  streamsWriting: boolean;  // 수행원이 생성 중 조각 신호([writing])를 내는가. 아니면 긴 출력을 쓰는 동안 조용하다
}

/** 4·6번 집사가 보는, 방금 끝난 실행의 사실. 게이트 검증기도 이것과 대조한다. */
export interface EvidenceFacts {
  runId: string;
  exitCode: number | null;
  aborted: boolean;
  durationMs: number;
  commits: string[];
  filesTouched: string[];
  finalMessage: string;     // 수행원이 쓴 완료 보고(주장)
  logText: string;          // 실행 로그 전문(수행원이 쓴 글이 섞여 있다)
  toolOutput: string;       // 도구가 낸 출력만(인용 대조용). 수행원이 쓴 글도, 수행원이 넣은 명령 문구도 들어 있지 않다
  runChange: { commits: number; files: number; known: boolean };   // 이번 실행에서 새로 생긴 커밋·바뀐 파일 수. git으로 잴 수 없으면 known=false
  carriedRuns: number;      // toolOutput에 함께 실린 앞선 실행 수(그 뒤로 코드가 바뀌지 않아 출력이 여전히 유효한 것만)
  logTail: string;          // 프롬프트용으로 자른 꼬리
  checks: string;           // 도구 출력에서 검증·테스트로 보이는 줄
  diffStat: string;
}

export interface ButlerContext {
  purpose: ButlerPurpose;
  state: GoalState;
  profile: string;
  recentRetros: string[];
  workers: WorkerStatus[];
  repo: RepoSnapshot;
  attachments: string[];    // 이미 inlineFile을 거친 본문
  observation: RunObservation | null;
  facts: EvidenceFacts | null;
  digest: string[];         // 7번 집사용 이벤트 요약
  files: string;            // 저장소 파일 목록(잘라 둔 것). 1·2·4번 집사가 본다
}

export interface ButlerDef<T> {
  id: ButlerId;
  seat: number;                              // 1~7
  schemaName: string;
  systemPrompt: string;
  buildUserMessage(ctx: ButlerContext): string;
  validate(json: unknown, ctx: ButlerContext): T;   // 스키마가 깨지면 SchemaError
  enforce?(report: T, ctx: ButlerContext): T;       // 프롬프트가 아닌 코드로 강제하는 규칙
  summarize(report: T): string;                     // 진행 출력 한 줄
}

// ── 스키마 검증 헬퍼 ──────────────────────────────────

export class SchemaError extends Error {
  constructor(public readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'SchemaError';
  }
}

export function obj(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new SchemaError(path, '객체여야 함');
  return value;
}

export function str(value: unknown, path: string, min = 1): string {
  if (typeof value !== 'string') throw new SchemaError(path, '문자열이어야 함');
  if (value.trim().length < min) throw new SchemaError(path, '비어 있음');
  return value.trim();
}

export function strOrNull(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  return str(value, path, 0) || null;
}

export function num(value: unknown, path: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new SchemaError(path, '숫자여야 함');
  if (value < min || value > max) throw new SchemaError(path, `${min}~${max} 범위를 벗어남(${value})`);
  return value;
}

export function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new SchemaError(path, 'true/false여야 함');
  return value;
}

export function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new SchemaError(path, `${allowed.join(' | ')} 중 하나여야 함(${JSON.stringify(value)})`);
  }
  return value as T;
}

export function list<T>(value: unknown, path: string, item: (v: unknown, p: string) => T, min = 0, max = Infinity): T[] {
  if (!Array.isArray(value)) throw new SchemaError(path, '배열이어야 함');
  if (value.length < min || value.length > max) {
    throw new SchemaError(path, `항목 수 ${value.length}개 — ${min}~${max === Infinity ? '∞' : max}개여야 함`);
  }
  return value.map((entry, index) => item(entry, `${path}[${index}]`));
}

export const strList = (value: unknown, path: string, min = 0, max = Infinity): string[] =>
  list(value, path, (v, p) => str(v, p), min, max);

/** 집사가 만든 주인 질문. 선택지 2~4개, 각 선택의 결과가 있어야 한다. id와 kind는 엔진이 다시 매긴다. */
export function ownerQuestion(value: unknown, path: string, kind: OwnerQuestion['kind']): OwnerQuestion {
  const o = obj(value, path);
  const options = list(o.options, `${path}.options`, (v, p) => {
    const option = obj(v, p);
    return { id: '', label: str(option.label, `${p}.label`), consequence: str(option.consequence, `${p}.consequence`) };
  }, 2, 4).map((option, index) => ({ ...option, id: String(index + 1) }));
  const rawDefault = o.defaultOptionId === null || o.defaultOptionId === undefined ? null : String(o.defaultOptionId);
  if (rawDefault !== null && !options.some((option) => option.id === rawDefault)) {
    throw new SchemaError(`${path}.defaultOptionId`, `선택지 id(${options.map((x) => x.id).join(', ')}) 중 하나이거나 null이어야 함`);
  }
  return {
    id: typeof o.id === 'string' ? o.id : '',
    kind,
    question: str(o.question, `${path}.question`),
    why: str(o.why, `${path}.why`),
    options,
    defaultOptionId: rawDefault,
    evidence: strList(o.evidence ?? [], `${path}.evidence`),
  };
}

// ── 프롬프트 조각 ─────────────────────────────────────

/** §4.8 공통 규칙. 모든 집사의 시스템 프롬프트에 들어간다. */
export const COMMON_RULES = `공통 규칙
1. 출력은 지정된 JSON 스키마 하나뿐이다. 앞뒤 설명·마크다운 펜스 없이 JSON만 낸다.
2. 주어진 입력만으로 판단하고, 파일을 읽거나 쓰지 않는다. 도구를 쓰지 않는다.
3. 모르면 null 또는 "unknown"으로 쓰고 지어내지 않는다. 판단의 근거는 evidence에 적는다(파일:줄, 명령 출력, 커밋 해시, 이벤트 seq).
4. 같은 입력에는 같은 판단을 낸다. 운에 기대지 않는다.
5. 주인에게 가는 글은 한국어로 짧고 담백하게, 결론부터 쓴다. 감탄사와 "훌륭합니다", "완벽합니다" 같은 말을 쓰지 않는다.
6. 다른 집사를 직접 부르지 않는다. 자기 출력만 낸다.
7. 센스 있는 집사는 주인의 시간을 아낀다. 주인이 이미 말한 것(요청·프로파일·지난 답변)은 다시 묻지 않고 그대로 반영하며, 말하지 않은 일을 넘겨짚어 키우지 않고, 주인이 되물을 필요가 없게 쓴다.`;

export function systemPrompt(seat: number, name: string, role: string, rules: string[], schemaName: string, schema: string): string {
  return [
    `너는 월터 집사단의 ${seat}번 집사 "${name}"다. ${role}`,
    `규칙\n${rules.map((rule) => `- ${rule}`).join('\n')}`,
    COMMON_RULES,
    `출력 스키마 (${schemaName})\n${schema}`,
    'JSON만 출력한다.',
  ].join('\n\n');
}

export function section(title: string, body: string | string[]): string {
  const text = Array.isArray(body) ? body.join('\n') : body;
  return `## ${title}\n${text.trim() === '' ? '(없음)' : text.trim()}`;
}

export const bullets = (items: string[]): string => (items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : '(없음)');

export function renderBrief(brief: TaskBrief | null): string {
  if (!brief) return '(브리프 없음)';
  return [
    `목표: ${brief.goal}`,
    `완료 기준:\n${brief.doneCriteria.map((c) => `- ${c.id}: ${c.statement} (확인: ${c.howToCheck})`).join('\n')}`,
    `하지 않는 것:\n${bullets(brief.nonGoals)}`,
    `제약:\n${bullets(brief.constraints)}`,
    `가정:\n${bullets(brief.assumptions)}`,
  ].join('\n');
}

export function renderPlan(plan: DelegationPlan | null, currentIndex = -1): string {
  if (!plan) return '(계획 없음)';
  const milestones = plan.milestones.map((m, index) => [
    `### ${m.id} ${m.title} — 수행원 ${m.worker}, 상한 ${m.maxMinutes}분${index === currentIndex ? ' ← 현재' : ''}`,
    `지시서:\n${m.order}`,
    `완료 조건:\n${m.doneWhen.map((d, i) => `- ${m.id}.d${i + 1}: ${d}`).join('\n')}`,
  ].join('\n'));
  return [
    ...milestones,
    `메모: ${plan.notes || '(없음)'}`,
    `제외한 수행원: ${plan.rejectedWorkers.map((r) => `${r.worker}(${r.reason})`).join(', ') || '(없음)'}`,
    ...(plan.changes && plan.changes.length > 0 ? [`중재로 덧붙은 지시:\n${bullets(plan.changes)}`] : []),
  ].join('\n\n');
}

/**
 * 주인이 이 목표에서 한 말: 질문 카드에 고른 답과 메모, 실행 중에 넣은 지시(walter steer).
 * 주인의 말이 다음 판단에 닿는 유일한 통로라서 모든 집사 호출에 넣는다(§9.4).
 */
export function renderAnswers(state: GoalState): string {
  const answers = state.ownerAnswers.map((answer) => {
    const question = state.questionLog.find((q) => q.id === answer.questionId);
    const option = question?.options.find((o) => o.id === answer.choiceId);
    const choice = option ? `${option.id}) ${option.label} — ${option.consequence}` : answer.choiceId ?? '(선택 없음)';
    return `- 질문 "${question?.question ?? answer.questionId}" → 답: ${choice}${answer.note ? ` / 메모: ${answer.note}` : ''}`;
  });
  const steers = (state.ownerSteers ?? []).map((steer) => `- 실행 중 지시(${steer.milestoneId}): ${steer.text}`);
  return answers.length + steers.length > 0 ? [...answers, ...steers].join('\n') : '(아직 없음)';
}

/**
 * 수행원 지시서에 싣는 주인의 말. 고른 선택지는 상태 머신과 집사가 이미 실행했으므로 싣지 않고,
 * 아무도 대신 실행해 주지 않는 것만 싣는다: 답에 붙인 메모와, 앞선 마일스톤에서 넣은 지시.
 */
export function ownerWordsForWorker(state: GoalState): string[] {
  const notes = state.ownerAnswers.filter((answer) => answer.note).map((answer) => {
    const question = state.questionLog.find((q) => q.id === answer.questionId);
    const option = question?.options.find((o) => o.id === answer.choiceId);
    return `"${question?.question ?? answer.questionId}" → ${option ? `${option.id}) ${option.label}` : '선택 없음'} / 메모: ${answer.note}`;
  });
  // 이번 마일스톤에서 받은 지시는 "이미 받은 지시"에 있다
  const steers = (state.ownerSteers ?? []).filter((steer) => !state.steerMessages.includes(steer.text))
    .map((steer) => `실행 중 지시(${steer.milestoneId}): ${steer.text}`);
  return [...notes, ...steers];
}

/**
 * walter가 일하는 방식. 집사가 이걸 모르면 "커밋하지 말 것" 같은, 엔진의 작업 규칙과 어긋나는 지시·기준을 지어낸다.
 */
export function renderWorkspace(ctx: ButlerContext): string {
  const { state, repo } = ctx;
  if (!repo.isGit) {
    return [
      `- git 저장소가 아니다: 수행원은 이 폴더에 파일을 직접 쓰고 커밋은 만들지 않는다 (${state.workdir}).`,
      '- 완료 기준·지시서에 커밋이나 브랜치를 요구하지 않는다.',
    ].join('\n');
  }
  return [
    `- 작업은 격리된 git worktree에서 한다${state.branch ? `: ${state.workdir} (브랜치 ${state.branch})` : ' (실행할 때 walter/<목표 id> 브랜치와 worktree가 만들어진다)'}. 원래 브랜치${repo.branch ? ` ${repo.branch}` : ''}와 원래 작업 트리는 건드리지 않는다.`,
    '- 수행원은 변경을 이 작업 브랜치에 커밋으로 남긴다. 커밋은 walter가 결과를 전달하는 방식이라 주인에게 물을 일도, 가정으로 적을 일도 아니다.',
    '- 완료 기준·지시서에 "커밋하지 않는다"를 넣지 않는다. 원래 브랜치로의 병합과 push·배포는 수행원이 하지 않고 주인이 직접 한다.',
    '- 원래 브랜치와 원래 작업 트리를 건드리지 않는 것은 walter가 보장한다. 완료 기준·완료 조건으로 쓰지 않는다(수행원은 작업 폴더 안에서만 확인할 수 있다).',
  ].join('\n');
}

export function renderRepo(ctx: ButlerContext): string {
  const { state, repo } = ctx;
  return [
    `경로: ${state.repoPath}`,
    repo.isGit ? `git: 브랜치 ${repo.branch ?? 'unknown'}, ${repo.dirty ? '커밋 안 된 변경 있음' : '깨끗함'}` : 'git 저장소 아님',
    `실행 환경: ${process.platform}, node ${process.version} (walter를 실행한 환경. 수행원도 같은 PC에서 돈다)`,
  ].join('\n');
}

export function renderWorkers(workers: WorkerStatus[]): string {
  return workers.map((w) => {
    const flags = w.args && w.args.length > 0 ? ` · 실행 플래그: ${w.args.join(' ')}` : '';
    return `- ${w.id}: ${w.probe.available ? `설치됨 (${w.probe.version ?? '버전 unknown'})${flags}` : `미설치 — ${w.probe.detail}`}`;
  }).join('\n');
}

/** 이 마일스톤의 문지기가 확인할 기준 목록. 마지막 마일스톤에서는 브리프의 완료 기준이 더해진다. */
export function gateCriteria(state: GoalState): Array<{ id: string; statement: string; howToCheck: string }> {
  const milestone = state.plan?.milestones[state.milestoneIndex];
  if (!milestone) return [];
  const own = milestone.doneWhen.map((statement, index) => ({ id: `${milestone.id}.d${index + 1}`, statement, howToCheck: '수행원 실행 결과에서 확인' }));
  const last = state.milestoneIndex === (state.plan?.milestones.length ?? 0) - 1;
  return last ? [...own, ...(state.brief?.doneCriteria ?? [])] : own;
}

// ── 호출: 검증 실패 시 1회 복구, 또 실패하면 예외(조용한 기본값 금지) ──

export interface ConsultResult<T> { report: T; raw: string; repaired: boolean }

export async function consult<T>(runner: ButlerRunner, def: ButlerDef<T>, ctx: ButlerContext, timeoutMs = 120000): Promise<ConsultResult<T>> {
  const request: ButlerRequest = {
    role: def.id, purpose: ctx.purpose, systemPrompt: def.systemPrompt,
    userMessage: def.buildUserMessage(ctx), schemaName: def.schemaName, timeoutMs,
  };
  const attempt = async (req: ButlerRequest): Promise<{ report: T; raw: string }> => {
    const response = await runner.run(req);
    if (response.json === undefined) throw new SchemaError('$', '본문에서 JSON 객체를 찾지 못함');
    return { report: def.validate(response.json, ctx), raw: response.raw };
  };
  let firstError: SchemaError;
  try {
    return { ...(await attempt(request)), repaired: false };
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    firstError = err;
  }
  const repair: ButlerRequest = {
    ...request,
    userMessage: `${request.userMessage}\n\n---\n직전 출력이 ${def.schemaName} 스키마 검증에 실패했다: ${firstError.message}\n위 스키마의 JSON만 다시 출력하라. 설명 금지.`,
  };
  try {
    return { ...(await attempt(repair)), repaired: true };
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    throw new ButlerOutputError(def.id, `${def.schemaName} 검증 실패 — 1차: ${firstError.message} / 복구 후: ${err.message}`);
  }
}
