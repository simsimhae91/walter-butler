import * as path from 'node:path';
import type { CriterionCheck, GateReport } from '../types.js';
import {
  type ButlerContext, type ButlerDef, type EvidenceFacts, SchemaError, bool, bullets, gateCriteria, list, obj,
  oneOf, renderAnswers, renderBrief, renderWorkspace, section, str, strList, strOrNull, systemPrompt,
} from './contract.js';
import { renderFacts } from './redteam.js';

const SCHEMA = `{
  "verdict": "PASS" | "REJECT",
  "milestoneId": "지금 검수하는 마일스톤 id",
  "checked": [{ "criterionId": "기준 id", "met": true | false, "evidence": "이번 실행 결과에서 그대로 인용한 근거. 없으면 '없음'" }],   // 주어진 기준 전부
  "missing": ["빠진 것"],
  "reworkOrder": "REJECT일 때 재작업 지시문(최대 5항목, 파일 이름과 할 일)" | null,
  "ownerSummary": "PASS일 때 주인용 요약 12줄 이내: 무엇이 되었나 / 어떻게 확인했나(증거 1~3개) / 남은 것 / 주인이 정할 것"
}`;

const NONE = new Set(['', '없음', 'none', 'n/a', '-', 'unknown']);

/** 증거가 이번 마일스톤 수행원 결과(변경 파일·커밋·실행 로그)를 실제로 인용하는가. */
export function citesWorkerResult(evidence: string, facts: EvidenceFacts): boolean {
  if (facts.filesTouched.some((file) => {
    const base = path.basename(file);
    return (file.length >= 3 && evidence.includes(file)) || (base.length >= 4 && evidence.includes(base));
  })) return true;
  if (facts.commits.some((commit) => commit.length >= 7 && evidence.includes(commit.slice(0, 7)))) return true;
  if (evidence.includes(facts.runId)) return true;
  const quoted = [...evidence.matchAll(/`([^`]{4,})`|"([^"]{4,})"|'([^']{4,})'|“([^”]{4,})”/g)]
    .map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim()).filter((q) => q.length >= 4);
  return quoted.some((quote) => facts.logText.includes(quote) || facts.finalMessage.includes(quote));
}

/**
 * 프롬프트가 아닌 코드로 거짓 통과를 막는다(§4.6-⑤, §4.8-6).
 * PASS라도 기준 하나라도 판정이 없거나, 못 채웠거나, 증거가 비었거나, 수행원 결과를 인용하지 않으면 강제 REJECT.
 */
export function enforceGate(report: GateReport, ctx: ButlerContext): GateReport {
  if (report.verdict !== 'PASS') return report;
  const required = gateCriteria(ctx.state);
  const problems: Array<{ id: string; why: string; statement: string; howToCheck: string }> = [];
  for (const criterion of required) {
    const check = report.checked.find((c) => c.criterionId === criterion.id);
    let why: string | null = null;
    if (!check) why = '판정이 없음';
    else if (!check.met) why = 'met=false인데 PASS';
    else if (NONE.has(check.evidence.trim().toLowerCase())) why = '증거 없음';
    else if (!ctx.facts) why = '대조할 수행원 실행 결과가 없음';
    else if (!citesWorkerResult(check.evidence, ctx.facts)) why = '증거가 수행원 결과(변경 파일·커밋·실행 로그)를 인용하지 않음';
    if (why) problems.push({ id: criterion.id, why, statement: criterion.statement, howToCheck: criterion.howToCheck });
  }
  if (problems.length === 0) return report;
  const reasons = problems.map((p) => `${p.id}: ${p.why}`);
  return {
    ...report,
    verdict: 'REJECT',
    missing: reasons,
    reworkOrder: [
      '문지기의 통과 판정에 실제 증거가 없어 엔진이 반려했다. 아래 기준을 직접 확인하고, 실행한 명령과 그 출력을 최종 보고에 그대로 남겨라.',
      ...problems.slice(0, 5).map((p) => `- ${p.id} "${p.statement}" — 확인 방법: ${p.howToCheck}`),
    ].join('\n'),
    ownerSummary: '',
    enforced: reasons,
  };
}

export const gate: ButlerDef<GateReport> = {
  id: 'gate',
  seat: 6,
  schemaName: 'GateReport',
  systemPrompt: systemPrompt(6, '문지기·품질 게이트', '결과가 완료 조건에 닿았는지 기준별로 확인해 PASS / REJECT를 낸다.', [
    '증거가 없으면 met:false. 주어진 기준 전부를 checked에 넣고 기준마다 met와 evidence를 채운다.',
    'evidence는 이번 실행 결과에서 그대로 인용한다: 변경 파일 경로, 커밋 해시, 실행 로그의 문구(백틱으로 감싼다). 인용 없는 PASS는 엔진이 REJECT로 바꾼다.',
    '테스트를 약화했거나 nonGoals를 건드렸으면 REJECT. 테스트를 지우거나 건너뛰게 고친 것도 약화다.',
    '재작업 지시는 파일 이름과 할 일을 지정, 최대 5항목.',
    'ownerSummary는 12줄 이내, 감탄 금지. 무엇이 되었나 / 어떻게 확인했나(증거 1~3개) / 남은 것 / 주인이 정할 것 순서로 쓴다.',
    '주인에게 로그 원문을 붙이지 않는다. 미사여구를 쓰지 않는다.',
    '이전에 반려한 사유가 고쳐졌는지부터 본다.',
  ], 'GateReport', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    const milestone = state.plan?.milestones[state.milestoneIndex];
    const criteria = gateCriteria(state);
    return [
      section('검수 대상', milestone ? `${milestone.id} ${milestone.title} (수행원 ${milestone.worker}, 시도 ${state.attempt})` : '(없음)'),
      section('확인할 기준 (전부 checked에 넣을 것)', bullets(criteria.map((c) => `${c.id}: ${c.statement} — 확인: ${c.howToCheck}`))),
      section('브리프', renderBrief(state.brief)),
      section('작업 방식', renderWorkspace(ctx)),
      section('이번 실행 결과', renderFacts(ctx)),
      section('레드팀 보고 (마감 직전)', state.postRedteam
        ? `${state.postRedteam.verdict} — ${state.postRedteam.summary}\n${bullets(state.postRedteam.findings.map((f) => `${f.id} [${f.severity}] ${f.claim} — ${f.evidence}`))}`
        : '(없음)'),
      section('중재 판정', state.ruling ? `${state.ruling.ruling} — ${state.ruling.basis}` : '(없음)'),
      section('이전 반려 사유', state.gate?.verdict === 'REJECT' && state.gate.milestoneId === milestone?.id
        ? `${bullets(state.gate.missing)}\n재작업 지시:\n${state.gate.reworkOrder ?? ''}`
        : '(없음)'),
      section('주인 답변 이력', renderAnswers(state)),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const verdict = oneOf(o.verdict, '$.verdict', ['PASS', 'REJECT'] as const);
    const milestoneId = str(o.milestoneId, '$.milestoneId');
    const current = ctx.state.plan?.milestones[ctx.state.milestoneIndex]?.id;
    if (current && milestoneId !== current) throw new SchemaError('$.milestoneId', `지금 검수 대상은 ${current}임`);
    const checked = list(o.checked, '$.checked', (v, p): CriterionCheck => {
      const c = obj(v, p);
      return {
        criterionId: str(c.criterionId, `${p}.criterionId`),
        met: bool(c.met, `${p}.met`),
        evidence: typeof c.evidence === 'string' ? c.evidence.trim() || '없음' : '없음',
      };
    }, 1);
    const reworkOrder = strOrNull(o.reworkOrder, '$.reworkOrder');
    if (verdict === 'REJECT' && !reworkOrder) throw new SchemaError('$.reworkOrder', 'REJECT인데 재작업 지시가 없음');
    const ownerSummary = typeof o.ownerSummary === 'string' ? o.ownerSummary.trim() : '';
    if (verdict === 'PASS') {
      if (!ownerSummary) throw new SchemaError('$.ownerSummary', 'PASS인데 주인용 요약이 없음');
      if (ownerSummary.split('\n').length > 12) throw new SchemaError('$.ownerSummary', '12줄을 넘음');
    }
    return { verdict, milestoneId, checked, missing: strList(o.missing ?? [], '$.missing'), reworkOrder: verdict === 'REJECT' ? reworkOrder : null, ownerSummary };
  },

  enforce: enforceGate,

  summarize(report) {
    if (report.verdict === 'PASS') return `PASS · ${report.checked.filter((c) => c.met).map((c) => c.criterionId).join(' ')} 확인`;
    return `REJECT · ${report.missing[0] ?? '빠진 것 있음'}${report.missing.length > 1 ? ` 외 ${report.missing.length - 1}건` : ''}${report.enforced ? ' [엔진 강제]' : ''}`;
  },
};
