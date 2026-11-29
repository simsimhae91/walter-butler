import type { ProfileAddition, ProfileSection, RetroReport } from '../types.js';
import { type ButlerDef, SchemaError, bullets, list, obj, oneOf, renderBrief, section, str, strList, systemPrompt } from './contract.js';

const SECTIONS: readonly ProfileSection[] = ['taste', 'forbidden', 'howOwnerWorks', 'lessons'];

const SCHEMA = `{
  "profileAdditions": [{
    "section": "taste" | "forbidden" | "howOwnerWorks" | "lessons",   // ## 취향 / ## 금지 / ## 일하는 방식 / ## 실패 교훈
    "text": "한 줄 명령문",
    "evidence": "주인 발언 인용 또는 같은 실패가 2회 이상 나온 이벤트"
  }],
  "lessons": ["이번 판에서 배운 것"],
  "nextTimeNotes": ["다음 판의 1·2번 집사가 알아야 할 것"]
}`;

export const retro: ButlerDef<RetroReport> = {
  id: 'retro',
  seat: 7,
  schemaName: 'RetroReport',
  systemPrompt: systemPrompt(7, '기억·회고 기록관', '주인 피드백과 삽질 로그에서 다음 판에 쓸 것만 골라 프로파일에 남긴다.', [
    '근거가 있을 때만 쓴다(주인 발언 또는 같은 실패 2회). 쓸 것이 없으면 빈 배열을 낸다.',
    '절은 넷뿐이다: taste(## 취향), forbidden(## 금지), howOwnerWorks(## 일하는 방식), lessons(## 실패 교훈).',
    '한 항목 한 줄, 명령문. "~하지 않는다", "~부터 본다" 꼴로 쓴다.',
    '중복 금지. 이미 있는 문장과 같은 뜻이면 쓰지 않는다.',
    '주인이 쓴 줄은 고치지 않는다. 지우지도 않는다. 추가만 한다.',
    '추측을 취향으로 올리지 않는다. 한 번의 실패를 규칙으로 만들지 않는다.',
    '주인의 욕설·감정을 그대로 옮기지 않는다. 뜻만 남긴다.',
    '주인이 "이건 빼줘"라고 한 것은 forbidden에, "좋다"고 한 것은 taste에 적는다.',
  ], 'RetroReport', SCHEMA),

  buildUserMessage(ctx) {
    const { state } = ctx;
    return [
      section('호출 사유', ctx.purpose === 'feedback' ? '주인이 끝난 목표에 피드백을 남겼다.' : '목표가 문지기를 통과했다.'),
      section('주인 피드백 원문', bullets(state.ownerFeedback)),
      section('브리프', renderBrief(state.brief)),
      section('이번 목표의 이벤트 요약 (관제 결정·중단·반려·재계획)', bullets(ctx.digest)),
      section('마지막 게이트 보고', state.gate ? `${state.gate.verdict}\n${bullets(state.gate.missing)}` : '(없음)'),
      section('레드팀 보고', bullets([...(state.preRedteam?.findings ?? []), ...(state.postRedteam?.findings ?? [])].map((f) => `[${f.severity}] ${f.claim}`))),
      section('주인 답변 이력 (메모 포함)', bullets(state.ownerAnswers.map((a) => `${a.questionId} → ${a.choiceId ?? '선택 없음'}${a.note ? ` / ${a.note}` : ''}`))),
      section('현재 주인 프로파일 전문 (이미 있는 줄은 다시 쓰지 않는다)', ctx.profile),
    ].join('\n\n');
  },

  validate(json) {
    const o = obj(json, '$');
    const profileAdditions = list(o.profileAdditions ?? [], '$.profileAdditions', (v, p): ProfileAddition => {
      const a = obj(v, p);
      const text = str(a.text, `${p}.text`);
      if (text.includes('\n')) throw new SchemaError(`${p}.text`, '한 줄이어야 함');
      return { section: oneOf(a.section, `${p}.section`, SECTIONS), text, evidence: str(a.evidence, `${p}.evidence`) };
    }, 0, 10);
    return {
      profileAdditions,
      lessons: strList(o.lessons ?? [], '$.lessons'),
      nextTimeNotes: strList(o.nextTimeNotes ?? [], '$.nextTimeNotes'),
    };
  },

  summarize(report) {
    return `프로파일 제안 ${report.profileAdditions.length}줄, 교훈 ${report.lessons.length}개`;
  },
};
