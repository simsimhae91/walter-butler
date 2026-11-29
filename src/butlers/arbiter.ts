import type { ArbitrationRuling, ButlerId, Conflict, OwnerQuestion, RedteamReport, Ruling } from '../types.js';
import {
  type ButlerContext, type ButlerDef, SchemaError, bullets, list, obj, oneOf, ownerQuestion, renderAnswers,
  renderBrief, renderPlan, renderWorkers, section, str, strList, systemPrompt,
} from './contract.js';
import { renderFacts } from './redteam.js';

const BUTLERS: readonly ButlerId[] = ['intent', 'strategy', 'monitor', 'redteam', 'arbiter', 'gate', 'retro'];
const PRE: readonly Ruling[] = ['PROCEED', 'PROCEED_WITH_CHANGES', 'REVISE_PLAN', 'ASK_OWNER', 'STOP'];
const POST: readonly Ruling[] = ['PROCEED', 'PROCEED_WITH_CHANGES', 'ORDER_FIX', 'REVISE_PLAN', 'ASK_OWNER', 'STOP'];

const SCHEMA = `{
  "ruling": "PROCEED" | "PROCEED_WITH_CHANGES" | "REVISE_PLAN" | "ORDER_FIX" | "ASK_OWNER" | "STOP",   // ORDER_FIX는 마감 직전(post)에만
  "basis": "판정 근거. 브리프 완료 기준 id(c1, c2 ...)를 인용한다",
  "changes": ["수행원에게 줄 변경 지시"],              // PROCEED_WITH_CHANGES / ORDER_FIX일 때 1개 이상
  "question": {                                       // ASK_OWNER일 때만. 아니면 null
    "question": "주인에게 묻는 한 문장",
    "why": "이걸 정하지 않으면 무엇을 못 하는지",
    "options": [{ "label": "한 줄", "consequence": "이걸 고르면 무엇을 얻고 무엇을 포기하는지" }],   // 2~4개
    "defaultOptionId": "1" | null,
    "evidence": ["근거"]
  } | null,
  "conflicts": [{ "between": ["redteam", "strategy"], "summary": "무엇이 부딪혔나" }]
}`;

const stageOf = (ctx: ButlerContext): 'pre' | 'post' => (ctx.purpose === 'post' ? 'post' : 'pre');
const redteamOf = (ctx: ButlerContext): RedteamReport | null => (stageOf(ctx) === 'post' ? ctx.state.postRedteam : ctx.state.preRedteam);

/** 주인이 이 충돌에 대해 방금 직접 답했는가. 그렇다면 주인의 답이 엔진의 강제 규칙보다 앞선다. */
function ownerJustDecided(ctx: ButlerContext): boolean {
  const { state } = ctx;
  if (state.ruling?.ruling !== 'ASK_OWNER') return false;
  const last = state.ownerAnswers.at(-1);
  return state.questionLog.some((q) => q.id === last?.questionId && q.kind === 'arbiter');
}

/**
 * 프롬프트가 아닌 코드로 강제하는 중재 규칙(§4.5).
 * ① 완료 조건 위반이 최우선 — 레드팀 BLOCK을 아무 변경 없이 PROCEED로 넘길 수 없다.
 * ② 같은 충돌이 두 번이면 ASK_OWNER — 집사끼리 도는 루프를 끊는다.
 * 주인이 방금 직접 답한 뒤에는 둘 다 적용하지 않는다.
 */
export function enforceArbiter(ruling: ArbitrationRuling, ctx: ButlerContext): ArbitrationRuling {
  if (ownerJustDecided(ctx)) return ruling;
  const stage = stageOf(ctx);
  const redteam = redteamOf(ctx);
  const criteria = ctx.state.brief?.doneCriteria ?? [];

  if (ctx.state.conflictRepeats >= 1 && ruling.ruling !== 'ASK_OWNER' && ruling.ruling !== 'STOP') {
    const findings = redteam?.findings ?? [];
    const question: OwnerQuestion = {
      id: '', kind: 'arbiter', defaultOptionId: null,
      question: stage === 'pre' ? '레드팀이 같은 지적을 다시 냈습니다. 계획을 어떻게 할까요?' : '고친 뒤에도 레드팀이 같은 지적을 다시 냈습니다. 어떻게 할까요?',
      why: '집사들끼리는 같은 자리에서 두 번 부딪혔습니다. 여기서부터는 주인의 판단이 필요합니다.',
      evidence: findings.map((f) => `${f.id} [${f.severity}] ${f.claim} — ${f.evidence}`),
      options: stage === 'pre' ? [
        { id: '1', label: '지적을 반영해 재계획한다', consequence: '2번 집사가 계획을 다시 짭니다. 시간이 더 듭니다.', action: 'replan' },
        { id: '2', label: '지금 계획으로 착수한다', consequence: '지적이 남은 채로 시작합니다. 재작업이 생길 수 있습니다.', action: 'start' },
        { id: '3', label: '중단', consequence: '지금까지의 산출물만 남기고 멈춥니다.', action: 'stop' },
      ] : [
        { id: '1', label: '지적대로 한 번 더 고친다', consequence: '같은 마일스톤을 다시 맡깁니다. 시간이 더 듭니다.', action: 'fix' },
        { id: '2', label: '지금 결과로 검수한다', consequence: '문지기에게 넘깁니다. 지적이 남아 반려될 수 있습니다.', action: 'toGate' },
        { id: '3', label: '중단', consequence: '지금까지의 산출물만 남기고 멈춥니다.', action: 'stop' },
      ],
    };
    return {
      ...ruling, ruling: 'ASK_OWNER', question, changes: [],
      enforced: [`같은 충돌 ${ctx.state.conflictRepeats + 1}회째 — ${ruling.ruling} 대신 주인에게 묻는다`],
    };
  }

  if (redteam?.verdict === 'BLOCK' && ruling.ruling === 'PROCEED') {
    const text = redteam.findings.map((f) => `${f.claim} ${f.evidence} ${f.ifIgnored}`).join(' ');
    const cited = criteria.filter((c) => text.includes(c.id)).map((c) => c.id);
    const basis = `레드팀 BLOCK을 변경 없이 넘길 수 없다 — 완료 기준 ${cited.length > 0 ? cited.join(', ') : criteria.map((c) => c.id).join(', ')} 위반 우려가 최우선`;
    const fixes = redteam.findings.map((f) => `${f.id}: ${f.fix}`);
    return stage === 'pre'
      ? { ...ruling, ruling: 'REVISE_PLAN', basis, changes: fixes, question: null, enforced: ['레드팀 BLOCK + PROCEED → REVISE_PLAN'] }
      : { ...ruling, ruling: 'ORDER_FIX', basis, changes: fixes, question: null, enforced: ['레드팀 BLOCK + PROCEED → ORDER_FIX'] };
  }
  return ruling;
}

export const arbiter: ButlerDef<ArbitrationRuling> = {
  id: 'arbiter',
  seat: 5,
  schemaName: 'ArbitrationRuling',
  systemPrompt: systemPrompt(5, '총괄 중재자', '집사끼리 부딪히면 브리프 기준으로 단일 결정을 내린다. 예산을 세는 재무관이 아니다.', [
    '완료 조건 위반이 최우선. 다른 어떤 이유보다 앞선다.',
    '증거 있는 쪽이 이긴다. 증거 없는 주장은 진다.',
    '주인의 가치 판단이 걸린 것만 ASK_OWNER. 가치 판단이란 취향·돈·외부 노출·되돌릴 수 없는 행동이다.',
    '기술적으로 결론 낼 수 있는 것을 묻지 않는다. 주인에게 기술 선택을 떠넘기지 않는다.',
    '둘 다 완료 조건을 만족하면 변경이 작고 싼 쪽을 고른다.',
    '같은 충돌 두 번이면 ASK_OWNER.',
    '상한을 늘려서 해결하지 않는다. 상한은 주인 답변으로만 바뀐다.',
    'basis에 브리프의 완료 기준 id를 인용한다.',
    'ASK_OWNER의 질문은 하나, 선택지 2~4개, 각 선택의 결과(무엇을 포기하는지)를 적는다.',
    '선택지는 주인의 답만으로 walter가 실제로 이어 갈 수 있는 것이어야 한다. walter는 수행원의 권한·설정·환경을 스스로 바꾸지 않는다. 그런 변경이 필요한 선택지에는 consequence에 "주인이 직접 할 일"(어느 파일의 무엇을 고치는지)을 적는다.',
    '주인 답변 이력에 이 충돌에 대한 답이 있으면 그 답을 따라 판정하고 다시 묻지 않는다. 주인의 메모는 changes에 옮겨 적는다.',
    '"둘 다 좋다" 같은 회피를 하지 않는다. 판정은 하나다.',
  ], 'ArbitrationRuling', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    const stage = stageOf(ctx);
    const redteam = redteamOf(ctx);
    return [
      section('중재 시점', stage === 'pre'
        ? `pre — 착수 전. 낼 수 있는 판정: ${PRE.join(' / ')}`
        : `post — 마감 직전. 낼 수 있는 판정: ${POST.join(' / ')}`),
      section('브리프 (완료 기준 id를 basis에 인용할 것)', renderBrief(state.brief)),
      section('계획 (2번 집사)', renderPlan(state.plan, stage === 'post' ? state.milestoneIndex : -1)),
      section(`레드팀 보고 (4번 집사) — ${redteam?.verdict ?? 'unknown'}`, redteam
        ? `${redteam.summary}\n${bullets(redteam.findings.map((f) => `${f.id} [${f.severity}] ${f.claim}\n  근거: ${f.evidence}\n  무시하면: ${f.ifIgnored}\n  고치는 법: ${f.fix}`))}`
        : '(없음)'),
      ...(stage === 'post' ? [section('수행원 실행 결과', renderFacts(ctx))] : []),
      section('상한 사용량', [
        `재계획 ${state.planRevisions}/${state.limits.maxPlanRevisions}`,
        `시도 ${state.attempt}/${state.limits.maxAttempts}`,
        `게이트 반려 ${state.gateRejects}/${state.limits.maxGateRejects}`,
        `같은 충돌 반복 ${state.conflictRepeats}회`,
      ]),
      section('쓸 수 있는 수행원 (실행 플래그는 .walter/config.json의 adapters.<수행원>.extraArgs. 주인만 바꾼다)', renderWorkers(ctx.workers)),
      section('주인 답변 이력', renderAnswers(state)),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const stage = stageOf(ctx);
    const ruling = oneOf(o.ruling, '$.ruling', stage === 'pre' ? PRE : POST);
    const basis = str(o.basis, '$.basis');
    const ids = (ctx.state.brief?.doneCriteria ?? []).map((c) => c.id);
    if (ids.length > 0 && !ids.some((id) => basis.includes(id))) {
      throw new SchemaError('$.basis', `브리프 완료 기준 id(${ids.join(', ')})를 인용해야 함`);
    }
    const needsChanges = ruling === 'PROCEED_WITH_CHANGES' || ruling === 'ORDER_FIX';
    const changes = strList(o.changes ?? [], '$.changes', needsChanges ? 1 : 0);
    let question: OwnerQuestion | null = null;
    if (ruling === 'ASK_OWNER') {
      if (o.question === null || o.question === undefined) throw new SchemaError('$.question', 'ASK_OWNER인데 질문이 없음');
      question = ownerQuestion(o.question, '$.question', 'arbiter');
    }
    const conflicts = list(o.conflicts ?? [], '$.conflicts', (v, p): Conflict => {
      const c = obj(v, p);
      const between = list(c.between, `${p}.between`, (b, bp) => oneOf(b, bp, BUTLERS), 2, 2);
      return { between: [between[0] as ButlerId, between[1] as ButlerId], summary: str(c.summary, `${p}.summary`) };
    });
    return { ruling, basis, changes, question, conflicts };
  },

  enforce: enforceArbiter,

  summarize(ruling) {
    const basis = ruling.basis.length > 60 ? `${ruling.basis.slice(0, 60)}…` : ruling.basis;
    return `${ruling.ruling} (근거: ${basis})${ruling.enforced ? ' [엔진 강제]' : ''}`;
  },
};
