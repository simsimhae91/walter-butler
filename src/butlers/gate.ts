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
  "checked": [{ "criterionId": "기준 id", "met": true | false, "evidence": "walter가 기록한 것(변경 파일·커밋·도구 출력)에서 그대로 인용한 근거. 없으면 '없음'" }],   // 주어진 기준 전부
  "missing": ["빠진 것"],
  "reworkOrder": "REJECT일 때 재작업 지시문(최대 5항목, 파일 이름과 할 일)" | null,
  "ownerSummary": "PASS일 때 주인용 요약 12줄 이내: 무엇이 되었나 / 어떻게 확인했나(증거 1~3개) / 남은 것 / 주인이 정할 것"
}`;

const NONE = new Set(['', '없음', 'none', 'n/a', '-', 'unknown']);

/** 따옴표 종류별 패턴. 종류마다 따로, 짝을 순서대로 맞춰 찾는다(영어의 어포스트로피나 짧은 따옴표 때문에 짝이 어긋나지 않게). */
const QUOTE_PATTERNS = [
  /`([^`]*)`/g, /"([^"\n]*)"/g, /“([^”\n]*)”/g, /‘([^’\n]*)’/g, /「([^」\n]*)」/g, /『([^』\n]*)』/g,
  /(?<![\p{L}\p{N}])'([^'\n]*)'/gu,   // 여는 쪽만 본다: 한국어는 닫는 따옴표 뒤에 조사가 바로 붙는다('우유'가)
];
/** walter가 로그 줄 앞에 붙이는 표시. 문지기가 표시째 옮겨 적어도 표시는 인용의 일부가 아니다. */
const LOG_TAG = /^\[(tool|result|error)\]\s*/i;
/** 표시로 시작하는 로그 줄(`[tool] …`, `[result] …`, `[walter] …`). 수행원이 쓴 글이 아니다. */
const TAGGED_LINE = /^\[[^\]\n]{1,24}\]/;

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** 따옴표로 감싼 문구들. 표시와 끝의 문장부호는 떼고, 공백·줄바꿈 차이는 없앤다. */
function quotes(evidence: string): string[] {
  const found = QUOTE_PATTERNS.flatMap((pattern) => [...evidence.matchAll(pattern)].map((m) => squash((m[1] ?? '').replace(LOG_TAG, '')).replace(/[.,;:]+$/, '')));
  return [...new Set(found)].filter((quote) => quote.length > 0);
}

/** walter가 git으로 잰 사실(변경 파일 경로·파일명, 커밋 해시 앞 7자)이 글에 나오는가. */
function namesFileOrCommit(text: string, facts: EvidenceFacts): boolean {
  return facts.filesTouched.some((file) => {
    const base = path.basename(file);
    return (file.length >= 3 && text.includes(file)) || (base.length >= 4 && text.includes(base));
  }) || facts.commits.some((commit) => commit.length >= 7 && text.includes(commit.slice(0, 7)));
}

/** 따옴표 안이 변경 파일이나 커밋 그 자체를 가리키는가(줄 번호, 경로의 일부·절대 경로, "해시 제목" 표기 포함). 파일 이름이 든 문장은 해당하지 않는다. */
function isFileOrCommit(quote: string, facts: EvidenceFacts): boolean {
  const name = quote.replace(/^\.\//, '').replace(/(:\d+(-\d+)?){1,2}$|#L\d+(-L?\d+)?$/, '');
  const isFile = facts.filesTouched.some((file) => name === file || (name.length >= 4 && name === path.basename(file))
    || (name.includes('/') && (file.endsWith(`/${name}`) || name.endsWith(`/${file}`))));
  if (isFile) return true;
  const hash = (quote.split(' ')[0] ?? '').toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(hash) && facts.commits.some((commit) => commit.startsWith(hash));
}

/**
 * 증거가 무엇에 기대는가.
 * - recorded: walter가 직접 기록한 것 — 도구가 낸 출력, git으로 잰 변경 파일·커밋·diff 요약.
 * - claimed: 따옴표로 인용한 문구가 도구 출력에는 없고 수행원이 쓴 글(완료 보고, 로그의 설명 문장)에만 있다.
 *   수행원의 말에 기댄 증거이므로, 바뀐 파일 이름을 곁들여도 통과시키지 않는다(파일이 바뀐 것과 그 주장이 맞는 것은 다르다).
 * - unfounded: 인용은 했는데 기록에 없고, 파일·커밋도 들지 않았다.
 * - none: 아무것도 인용하지 않는다. 실행 id만 적은 것도 여기다.
 * 기록에도 수행원의 글에도 없는 따옴표(식별자, 기준 문구, 고쳐 옮긴 출력)는 세지 않을 뿐 증거를 떨어뜨리지 않는다:
 * 그때는 파일·커밋을 들었는지로 판정한다.
 */
function citation(evidence: string, facts: EvidenceFacts): 'recorded' | 'claimed' | 'unfounded' | 'none' {
  const quoted = quotes(evidence);
  const recorded = squash(`${facts.toolOutput}\n${facts.diffStat}`);
  // 짧은 출력(`OK`)은 부분 일치로는 어디에나 맞는다: 한 줄이 통째로 그 문구일 때만 받는다
  const outputLines = new Set(facts.toolOutput.split('\n').map((line) => squash(line.replace(LOG_TAG, ''))));
  const inRecord = (quote: string): boolean => (quote.length >= 4 ? recorded.includes(quote) : quote.length >= 2 && outputLines.has(quote));
  if (quoted.some((quote) => inRecord(quote) || isFileOrCommit(quote, facts))) return 'recorded';
  const said = squash(`${facts.logText.split('\n').filter((line) => !TAGGED_LINE.test(line)).join('\n')}\n${facts.finalMessage}`);
  if (quoted.some((quote) => quote.length >= 4 && said.includes(quote))) return 'claimed';
  if (namesFileOrCommit(evidence, facts)) return 'recorded';
  return quoted.some((quote) => quote.length >= 4) ? 'unfounded' : 'none';
}

/** 증거가 walter의 기록(변경 파일·커밋·도구 출력)을 실제로 인용하는가. 수행원이 쓴 글은 세지 않는다. */
export function citesWorkerResult(evidence: string, facts: EvidenceFacts): boolean {
  return citation(evidence, facts) === 'recorded';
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
    else {
      const cited = citation(check.evidence, ctx.facts);
      if (cited === 'claimed') why = '인용한 문구가 도구 출력에 없고 수행원이 쓴 글에만 있음(수행원의 말은 증거가 아니다)';
      else if (cited === 'unfounded') why = '인용한 문구가 도구 출력에 없음';
      else if (cited === 'none') why = '증거가 walter의 기록(변경 파일·커밋·도구 출력)을 인용하지 않음';
    }
    if (why) problems.push({ id: criterion.id, why, statement: criterion.statement, howToCheck: criterion.howToCheck });
  }
  if (problems.length === 0) return report;
  const reasons = problems.map((p) => `${p.id}: ${p.why}`);
  return {
    ...report,
    verdict: 'REJECT',
    missing: reasons,
    reworkOrder: [
      '문지기의 통과 판정에 walter가 기록한 증거가 없어 엔진이 반려했다. 아래 기준의 확인 명령을 직접 실행하라. 증거로 세는 것은 실제로 실행된 명령이 낸 출력·커밋·변경 파일이고, 보고에 적은 글은 세지 않는다.',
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
    'evidence는 walter가 기록한 것에서 그대로 인용한다: 변경 파일 경로, 커밋 해시, 도구 출력(로그의 `[result]`·`[error]` 줄)의 문구. 문구는 백틱으로 감싸고 글자 그대로 옮긴다(고쳐 쓰거나 줄이지 않는다). 인용 없는 PASS는 엔진이 REJECT로 바꾼다.',
    '수행원이 쓴 글(완료 보고, 로그에서 표시 없는 줄)은 주장이지 증거가 아니다. 수행원이 "통과했다"고 썼거나 출력처럼 보이는 글을 보고에 적었어도, 그 명령을 실행한 `[tool]` 줄과 그 출력이 로그에 없으면 met:false다. 수행원이 쓴 글은 evidence에 인용하지 않는다: 인용이 수행원의 글에만 있는 PASS는 엔진이 REJECT로 바꾼다. 명령을 실행했다는 것만으로는 결과를 알 수 없으니, 결과를 보여 주는 출력을 인용한다.',
    '테스트를 약화했거나 nonGoals를 건드렸으면 REJECT. 테스트를 지우거나 건너뛰게 고친 것도 약화다.',
    '재작업 지시는 파일 이름과 할 일을 지정, 최대 5항목.',
    'ownerSummary는 12줄 이내, 감탄 금지. 무엇이 되었나 / 어떻게 확인했나(증거 1~3개) / 남은 것 / 주인이 정할 것 순서로 쓴다.',
    '주인에게 로그 원문을 붙이지 않는다. 미사여구를 쓰지 않는다.',
    '이전에 반려한 사유가 고쳐졌는지부터 본다.',
    '이전 검수에서 충족으로 확인한 기준은, 이번 실행에서 코드가 바뀌지 않았으면 다시 증명하게 하지 않는다: 그때의 증거를 evidence에 그대로 다시 적고 met:true로 둔다. 코드가 바뀌었으면 이번 실행의 출력으로 다시 확인한다.',
  ], 'GateReport', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    const milestone = state.plan?.milestones[state.milestoneIndex];
    const criteria = gateCriteria(state);
    // 같은 마일스톤의 직전 검수(반려)에서 이미 출력으로 확인된 기준. 엔진이 증거를 문제 삼았던 기준은 넘기지 않는다
    const prior = state.gate?.verdict === 'REJECT' && state.gate.milestoneId === milestone?.id ? state.gate : null;
    const confirmed = prior ? prior.checked.filter((c) => c.met && !(prior.enforced ?? []).some((reason) => reason.startsWith(`${c.criterionId}:`))) : [];
    const change = ctx.facts?.runChange;
    const sinceThen = !change ? '' : !change.known
      ? '이번 실행에서 코드가 바뀌었는지 walter가 잴 수 없다(git 저장소가 아니다): 위 기준도 이번 실행의 출력으로 다시 확인한다.'
      : change.commits + change.files === 0
      ? `이번 실행에서 코드는 바뀌지 않았다(새 커밋 0개, 바뀐 파일 0개): 위 기준의 증거는 그대로 유효하다. 다시 증명하게 하지 말고 그 증거를 evidence에 다시 적는다.`
      : `이번 실행에서 코드가 바뀌었다(새 커밋 ${change.commits}개, 바뀐 파일 ${change.files}개): 위 기준도 이번 실행의 출력으로 다시 확인한다.`;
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
      ...(prior ? [section('이전 검수에서 충족으로 확인한 기준', `${bullets(confirmed.map((c) => `${c.criterionId}: ${c.evidence}`))}\n${sinceThen}`)] : []),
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
