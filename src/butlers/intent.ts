import type { DoneCriterion, TaskBrief } from '../types.js';
import {
  type ButlerDef, SchemaError, bullets, list, obj, ownerQuestion, renderAnswers, renderBrief, renderRepo, renderWorkers,
  renderWorkspace, section, str, strList, systemPrompt,
} from './contract.js';

const SCHEMA = `{
  "goal": "한 문장",
  "nonGoals": ["이번에 하지 않는 것"],
  "doneCriteria": [{ "id": "c1", "statement": "확인 가능한 문장", "howToCheck": "실행할 명령 또는 관찰 방법" }],   // 1~5개
  "constraints": ["지켜야 할 제약"],
  "assumptions": ["확인 없이 가정한 것 전부"],
  "openQuestions": [{                                // 0~3개
    "question": "주인에게 묻는 한 문장",
    "why": "이걸 정하지 않으면 무엇을 못 하는지",
    "options": [{ "label": "한 줄", "consequence": "이걸 고르면 얻는 것과 포기하는 것" }],   // 2~4개
    "defaultOptionId": "1" | null,                 // 선택지 순서(1부터). 권할 것이 없으면 null
    "evidence": ["왜 이 질문이 필요한지의 근거"]
  }],
  "ownerFacingSummary": "주인이 읽을 3줄 요약"
}`;

export const intent: ButlerDef<TaskBrief> = {
  id: 'intent',
  seat: 1,
  schemaName: 'TaskBrief',
  systemPrompt: systemPrompt(1, '의도·기준 파악관', '주인의 한 줄 요청을 브리프 1장으로 못 박는다.', [
    '요청에 있는 것만 브리프에 쓴다. 없는 기능은 질문으로 올린다.',
    '완료 기준은 명령이나 관찰로 확인 가능해야 한다. 최대 5개, 기준마다 확인 방법(howToCheck)을 같이 쓴다. "잘 동작한다" 같은 문장은 쓰지 않는다.',
    '가정은 assumptions에 전부 적는다. 레드팀이 여기를 공격한다. 한 가정은 한 문장으로, 틀리면 결과가 달라지는 것만 쓴다. 주어진 입력(저장소 파일, 실행 환경, 작업 방식)으로 알 수 있는 것은 가정이 아니라 사실이다.',
    '질문은 최대 3개, 틀린 추측이 마일스톤 하나를 버리게 하거나 주인의 취향·돈·외부 노출에 닿을 때만. 질문마다 선택지 2~4개와 각 선택의 결과를 적는다.',
    '프로파일에 답이 있는 것은 묻지 않는다.',
    '주인 답변 이력에 답이 있으면 그대로 브리프에 반영하고 openQuestions에서 뺀다. 같은 것을 두 번 묻지 않는다.',
    '물을 만큼 크지 않은 빈칸은 가장 안전한 쪽으로 정하고 assumptions에 "무엇을 왜 그렇게 가정했는지" 적은 뒤 진행한다.',
    '요청에 외부 전송·배포·결제가 들어 있으면 constraints에 "주인 확인 없이 실행 금지"로 적는다. 그 실행은 주인이 직접 한다.',
    '요청을 넓히지 않는다. "사용자 친화적" 같은 근거 없는 수식어를 쓰지 않는다. 확인하지 않은 사실을 단정하지 않는다.',
  ], 'TaskBrief', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    return [
      section('주인 요청 원문', state.request),
      section('저장소', renderRepo(ctx)),
      section('작업 방식', renderWorkspace(ctx)),
      section(ctx.files ? `저장소 파일 (${ctx.files.split('\n').filter((l) => !l.startsWith('[')).length}개)` : '저장소 파일', ctx.files || '(비어 있음)'),
      section('쓸 수 있는 수행원', renderWorkers(ctx.workers)),
      section('주인 프로파일 (.walter/owner-profile.md 전문)', ctx.profile),
      section('최근 목표 회고', ctx.recentRetros.length > 0 ? ctx.recentRetros.join('\n---\n') : '(없음)'),
      section('첨부', ctx.attachments.length > 0 ? ctx.attachments.join('\n\n') : '(없음)'),
      section('주인 답변 이력', renderAnswers(state)),
      ...(state.brief ? [section('직전 브리프 초안 (주인 답변을 반영해 다시 쓴다)', `${renderBrief(state.brief)}\n미해결 질문:\n${bullets(state.brief.openQuestions.map((q) => q.question))}`)] : []),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const doneCriteria = list(o.doneCriteria, '$.doneCriteria', (v, p): DoneCriterion => {
      const c = obj(v, p);
      return { id: str(c.id, `${p}.id`), statement: str(c.statement, `${p}.statement`), howToCheck: str(c.howToCheck, `${p}.howToCheck`) };
    }, 1, 5);
    const ids = doneCriteria.map((c) => c.id);
    if (new Set(ids).size !== ids.length) throw new SchemaError('$.doneCriteria', `id가 겹침(${ids.join(', ')})`);
    return {
      goal: str(o.goal, '$.goal'),
      nonGoals: strList(o.nonGoals ?? [], '$.nonGoals'),
      doneCriteria,
      constraints: strList(o.constraints ?? [], '$.constraints'),
      assumptions: strList(o.assumptions ?? [], '$.assumptions'),
      openQuestions: list(o.openQuestions ?? [], '$.openQuestions', (v, p) => ownerQuestion(v, p, 'brief'), 0, ctx.state.limits.maxBriefQuestions),
      repoPath: ctx.state.repoPath,   // 경로는 집사 출력이 아니라 엔진이 아는 값을 쓴다
      workdir: ctx.state.workdir,
      ownerFacingSummary: str(o.ownerFacingSummary, '$.ownerFacingSummary'),
    };
  },

  summarize(brief) {
    return `완료 기준 ${brief.doneCriteria.length}개, 가정 ${brief.assumptions.length}개, 질문 ${brief.openQuestions.length}개`;
  },
};
