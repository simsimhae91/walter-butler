import type { DelegationPlan, Milestone, WorkerId } from '../types.js';
import {
  type ButlerDef, SchemaError, bullets, list, num, obj, oneOf, renderAnswers, renderBrief, renderPlan,
  renderRepo, renderWorkers, renderWorkspace, section, str, strList, strOrNull, systemPrompt,
} from './contract.js';

const WORKERS: readonly WorkerId[] = ['sz', 'claude', 'codex', 'mock'];

const SCHEMA = `{
  "milestones": [{                                   // 1~5개. 한 번에 끝낼 수 있는 일이면 1개
    "id": "m1",
    "title": "짧은 제목",
    "worker": "sz" | "claude" | "codex" | "mock",    // 설치된 것만
    "order": "수행원에게 그대로 넘길 완전한 지시서: 무엇을, 어느 파일에, 어떻게 검증하고, 언제 멈출지. 끝에 '다음은 하지 말 것' 목록",
    "doneWhen": ["명령 또는 관찰로 확인 가능한 문장"],   // 2~4개
    "maxMinutes": 60,
    "parallelGroup": null                           // 병렬 후보끼리 같은 이름. 이번에는 실행하지 않는다
  }],
  "notes": "수행원 선택 이유 한 줄씩",
  "rejectedWorkers": [{ "worker": "sz", "reason": "제외한 이유" }]
}`;

export const strategy: ButlerDef<DelegationPlan> = {
  id: 'strategy',
  seat: 2,
  schemaName: 'DelegationPlan',
  systemPrompt: systemPrompt(2, '전략·위임 지휘관', '브리프를 누구에게, 어떤 마일스톤으로, 어떤 지시서로 맡길지 정한다.', [
    '수행원 선택 이유를 한 줄로 쓴다(notes).',
    '선택 기준: 화면·유저 플로우·디자인 검증이 중심이면 sz. 스크립트·백엔드·리팩터·테스트·단발 작업은 claude. 두 번째 모델의 눈이 필요하거나 Claude 쪽이 막혔을 때 codex. 조사·문서 정리는 claude.',
    '마일스톤은 1~5개, 각각 30분~2시간 분량. 한 번에 끝낼 수 있는 크기로 쪼갠다.',
    '한 번에 끝낼 수 있는 일은 쪼개지 않고 1개로 둔다. 마일스톤 하나마다 수행원을 새로 띄우고 검수(레드팀·문지기)를 한 번씩 더 돌리므로, 작은 일을 억지로 나누면 주인의 시간과 비용만 든다. 중간에 확인할 가치가 있는 경계가 있을 때만 나눈다.',
    '지시서는 그대로 실행 가능하게: 파일, 검증 명령, 멈출 조건.',
    'doneWhen은 명령 또는 관찰로 확인 가능한 문장 2~4개.',
    'nonGoals를 지시서에 옮겨 적는다. 각 지시서 끝에 "다음은 하지 말 것"으로 둔다.',
    '설치되지 않은 수행원은 고르지 않는다. rejectedWorkers에는 "쓸 수 있는 수행원" 목록에 있는 것 중 고르지 않은 것만 이유와 함께 적고, 목록에 없는 수행원은 언급하지 않는다.',
    '지시서의 작업 폴더·커밋 규칙은 "작업 방식"에 적힌 그대로 따른다. 수행원에게 커밋을 금지하지 않는다(push·병합·배포는 금지).',
    '마일스톤이 둘 이상이면 첫 마일스톤은 되돌리기 쉬운 것(스캐폴드·타입·실패하는 테스트)부터.',
    '같은 일을 두 수행원에 중복 배정하지 않는다. "조사만 하는" 마일스톤을 만들지 않는다(산출 파일 필수). 마일스톤은 6개 이상 만들지 않는다.',
    '재계획일 때는 레드팀 지적·중재 판정·주인 답변을 반영하고, 이미 통과한 마일스톤은 다시 넣지 않는다.',
  ], 'DelegationPlan', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    const replan = ctx.purpose === 'replan';
    return [
      section('브리프', renderBrief(state.brief)),
      section('쓸 수 있는 수행원 (probe 결과)', renderWorkers(ctx.workers)),
      section('저장소', renderRepo(ctx)),
      section('작업 방식', renderWorkspace(ctx)),
      section(ctx.files ? `저장소 파일 (${ctx.files.split('\n').filter((l) => !l.startsWith('[')).length}개)` : '저장소 파일', ctx.files || '(비어 있음)'),
      section('주인 프로파일', ctx.profile),
      section('주인 답변 이력', renderAnswers(state)),
      ...(replan ? [
        section('직전 계획 (이것을 고친다)', renderPlan(state.plan, state.milestoneIndex)),
        section('이미 통과한 마일스톤', bullets(state.completed.map((c) => `${c.milestoneId} ${c.title} (${c.worker})`))),
        section('레드팀 지적', bullets([...(state.preRedteam?.findings ?? []), ...(state.postRedteam?.findings ?? [])]
          .map((f) => `[${f.severity}] ${f.claim} — 근거: ${f.evidence} — 고치는 법: ${f.fix}`))),
        section('중재 판정', state.ruling ? `${state.ruling.ruling} — ${state.ruling.basis}\n${bullets(state.ruling.changes)}` : '(없음)'),
        section('직전 관제 판정', state.monitor ? `${state.monitor.action} — ${state.monitor.reason}` : '(없음)'),
      ] : []),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const usable = ctx.workers.filter((w) => w.probe.available).map((w) => w.id);
    const maxMinutes = Math.max(1, Math.round(ctx.state.limits.maxWallClockMs / 60000));
    const milestones = list(o.milestones, '$.milestones', (v, p): Milestone => {
      const m = obj(v, p);
      const id = str(m.id, `${p}.id`);
      if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) throw new SchemaError(`${p}.id`, '영문·숫자·-·_ 24자 이내여야 함');
      const worker = oneOf(m.worker, `${p}.worker`, WORKERS);
      if (!usable.includes(worker)) {
        throw new SchemaError(`${p}.worker`, `설치되지 않았거나 허용되지 않은 수행원 ${worker} (쓸 수 있는 것: ${usable.join(', ') || '없음'})`);
      }
      return {
        id, title: str(m.title, `${p}.title`), worker, order: str(m.order, `${p}.order`),
        doneWhen: strList(m.doneWhen, `${p}.doneWhen`, 2, 4),
        maxMinutes: num(m.maxMinutes, `${p}.maxMinutes`, 1, maxMinutes),
        parallelGroup: strOrNull(m.parallelGroup, `${p}.parallelGroup`),
      };
    }, 1, 5);
    const ids = milestones.map((m) => m.id);
    if (new Set(ids).size !== ids.length) throw new SchemaError('$.milestones', `id가 겹침(${ids.join(', ')})`);
    return {
      milestones,
      notes: str(o.notes, '$.notes'),
      // 주인이 허용한 후보 밖의 수행원은 "제외"라고 적을 것도 없다: 계획에 남기지 않는다
      rejectedWorkers: list(o.rejectedWorkers ?? [], '$.rejectedWorkers', (v, p) => {
        const r = obj(v, p);
        return { worker: oneOf(r.worker, `${p}.worker`, WORKERS), reason: str(r.reason, `${p}.reason`) };
      }).filter((r) => ctx.workers.some((w) => w.id === r.worker)),
      changes: [],
    };
  },

  summarize(plan) {
    const assigned = plan.milestones.map((m) => `${m.id} ${m.worker}`).join(' / ');
    const rejected = plan.rejectedWorkers.map((r) => `${r.worker}(${r.reason})`).join(', ');
    return rejected ? `${assigned} · 제외: ${rejected}` : assigned;
  },
};
