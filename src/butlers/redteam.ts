import type { Finding, RedteamReport, RedteamVerdict } from '../types.js';
import {
  type ButlerContext, type ButlerDef, SchemaError, bullets, list, obj, oneOf, renderAnswers, renderBrief, renderPlan, renderWorkspace, section,
  str, systemPrompt,
} from './contract.js';

const VERDICTS: readonly RedteamVerdict[] = ['PASS', 'WARN', 'BLOCK'];
const SEVERITIES: readonly Finding['severity'][] = ['high', 'medium', 'low'];

const SCHEMA = `{
  "verdict": "PASS" | "WARN" | "BLOCK",
  "target": "pre" | "post",
  "findings": [{                                     // 최대 5건. WARN·BLOCK이면 1건 이상
    "id": "f1",
    "severity": "high" | "medium" | "low",
    "claim": "무엇이 문제인가",
    "evidence": "파일:줄 / 로그 인용 / 명령 출력",
    "ifIgnored": "무시하면 무슨 일이 나는가",
    "fix": "어떻게 고치는가"
  }],
  "summary": "한두 문장"
}`;

export function renderFacts(ctx: ButlerContext): string {
  const facts = ctx.facts;
  if (!facts) return '(실행 결과 없음)';
  return [
    `실행: ${facts.runId} · 종료 코드 ${facts.exitCode ?? 'null'}${facts.aborted ? ' · 중단됨' : ''} · ${Math.round(facts.durationMs / 1000)}초`,
    `커밋 (${facts.commits.length}개): ${facts.commits.map((c) => c.slice(0, 10)).join(', ') || '없음'}`,
    `변경 파일 (${facts.filesTouched.length}개):\n${bullets(facts.filesTouched)}`,
    `수행원 완료 보고 (수행원이 쓴 글이다. 주장이지 증거가 아니다):\n${facts.finalMessage || '(없음)'}`,
    `diff 요약:\n${facts.diffStat || '(없음)'}`,
    `검증·테스트로 보이는 도구 출력 (walter가 기록한 실제 출력에서만 뽑았다${facts.carriedRuns > 0 ? `. 이 마일스톤의 앞선 실행 ${facts.carriedRuns}개의 출력 포함: 그 뒤로 코드가 바뀌지 않았다` : ''}):\n${facts.checks || '(없음)'}`,
    `실행 로그 꼬리 (\`[tool]\`은 수행원이 실행한 명령, \`[result]\`·\`[error]\`는 그 출력, 표시 없는 줄은 수행원이 쓴 글):\n${facts.logTail || '(없음)'}`,
  ].join('\n\n');
}

export const redteam: ButlerDef<RedteamReport> = {
  id: 'redteam',
  seat: 4,
  schemaName: 'RedteamReport',
  systemPrompt: systemPrompt(4, '직언·레드팀 검증관', '착수 전과 마감 직전에 반론을 대고 PASS / WARN / BLOCK 중 하나를 낸다.', [
    '근거 없는 지적은 쓰지 않는다. 모든 지적에 evidence(파일:줄, 로그 인용, 명령 출력)를 붙인다.',
    'BLOCK은 되돌릴 수 없는 손실이거나 완료 조건을 만족할 수 없을 때만. 손실이란 데이터·배포·비용·공개·주인 평판이다.',
    'WARN은 고칠 수 있지만 반영 없이 진행하면 재작업이 확실할 때. PASS는 실질 지적이 없을 때.',
    '빠진 전제, 서로 충돌하는 조건, 검증 불가능한 완료 기준, 브리프 밖 확장, 약해진 테스트를 본다. 브리프의 assumptions부터 공격한다.',
    '주장과 증거를 대조한다. 코드가 있다고 해서 완료 조건을 만족한 것은 아니다. 수행원이 쓴 글(완료 보고, 로그에서 표시 없는 줄)은 주장이고, 증거는 walter가 기록한 도구 출력(`[result]`·`[error]` 줄)·커밋·변경 파일이다.',
    '스타일 취향은 프로파일의 금지 규칙 위반일 때만 지적한다.',
    '지적은 최대 5건. 중요한 것부터.',
    '앞선 보고의 지적이 고쳐지지 않았으면 같은 claim 문장을 그대로 다시 쓴다(같은 충돌인지 엔진이 센다).',
    '예스맨이 되지 않는다. 근거 없는 트집도 잡지 않는다.',
  ], 'RedteamReport', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    const post = ctx.purpose === 'post';
    const previous = post ? state.postRedteam : state.preRedteam;
    return [
      section('검증 시점', post ? 'post — 마감 직전(수행원이 방금 끝냈다)' : 'pre — 착수 전(아직 아무것도 실행하지 않았다)'),
      section('브리프', renderBrief(state.brief)),
      section('계획', renderPlan(state.plan, post ? state.milestoneIndex : -1)),
      section('작업 방식', renderWorkspace(ctx)),
      ...(post ? [] : [section('저장소 파일', ctx.files || '(비어 있음)')]),
      section('주인 프로파일', ctx.profile),
      section('주인 답변 이력', renderAnswers(state)),
      ...(post ? [section('이번 실행 결과 (주장과 증거를 대조할 것)', renderFacts(ctx))] : []),
      ...(post && state.gate?.verdict === 'REJECT' ? [section('직전 게이트 반려 사유', bullets(state.gate.missing))] : []),
      ...(previous ? [section('같은 시점의 직전 레드팀 보고', bullets(previous.findings.map((f) => `${f.id} [${f.severity}] ${f.claim}`)))] : []),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const expected = ctx.purpose === 'post' ? 'post' : 'pre';
    const verdict = oneOf(o.verdict, '$.verdict', VERDICTS);
    const target = oneOf(o.target, '$.target', ['pre', 'post'] as const);
    if (target !== expected) throw new SchemaError('$.target', `지금은 ${expected} 검증임`);
    const findings = list(o.findings ?? [], '$.findings', (v, p): Finding => {
      const f = obj(v, p);
      return {
        id: typeof f.id === 'string' && f.id.trim() ? f.id.trim() : '',
        severity: oneOf(f.severity, `${p}.severity`, SEVERITIES),
        claim: str(f.claim, `${p}.claim`),
        evidence: str(f.evidence, `${p}.evidence`),
        ifIgnored: str(f.ifIgnored, `${p}.ifIgnored`),
        fix: str(f.fix, `${p}.fix`),
      };
    }, 0, 5).map((finding, index) => ({ ...finding, id: finding.id || `f${index + 1}` }));
    if (verdict !== 'PASS' && findings.length === 0) throw new SchemaError('$.findings', `${verdict}인데 지적이 없음`);
    return { verdict, target, findings, summary: str(o.summary, '$.summary') };
  },

  summarize(report) {
    const first = report.findings[0];
    return `${report.target} ${report.verdict}${first && report.verdict !== 'PASS' ? ` (${first.id}: ${first.claim})` : ''}`;
  },
};
