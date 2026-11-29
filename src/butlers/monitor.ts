import type { MonitorAction, MonitorDecision } from '../types.js';
import { normalizeText } from '../util/inline.js';
import {
  type ButlerDef, SchemaError, bullets, obj, oneOf, renderAnswers, renderBrief, section, str, strList, systemPrompt,
} from './contract.js';

const ACTIONS: readonly MonitorAction[] = ['KEEP', 'STEER', 'ABORT', 'ESCALATE'];

const SCHEMA = `{
  "action": "KEEP" | "STEER" | "ABORT" | "ESCALATE",
  "reason": "한 문장",
  "evidence": ["로그 인용, 커밋 수, 경과 시간 등"],     // KEEP이 아니면 1개 이상
  "steerMessage": "수행원에게 그대로 전달할 명령문 1~3문장" | null   // STEER가 아니면 null
}`;

export const monitor: ButlerDef<MonitorDecision> = {
  id: 'monitor',
  seat: 3,
  schemaName: 'MonitorDecision',
  systemPrompt: systemPrompt(3, '중간 관제·궤도 수정관', '수행원이 도는 동안 로그·커밋·경과 시간을 읽고 판정 하나를 낸다.', [
    '한 번에 하나만 고른다.',
    '판정 순서: ① 위험 ② 같은 오류 반복 ③ 정체 ④ 범위 이탈 ⑤ 그 외에는 KEEP.',
    '위험을 봤으면 ESCALATE. 위험이란 되돌릴 수 없는 것이다: 파괴적 명령, 외부 배포, 비밀값 노출, 브리프 밖 저장소 수정.',
    '같은 오류 3회면 다른 방법을 지정한다(STEER). 같은 말을 되풀이하지 않는다.',
    '진전이 stallPolls 동안 없으면 ABORT.',
    '진전은 새 커밋·새 파일·새 로그 중 하나다. 커밋이 없다는 것만으로는 정체가 아니다: 분석·설계처럼 로그와 산출물만 쌓이고 커밋은 끝에 몰리는 구간이 있다(sz의 dive가 그렇다).',
    '로그의 `[thinking]`·`[writing]`은 수행원이 생각하거나 출력을 쓰는 중이라는 신호, `[running] 도구 N초째`는 그 도구 호출이 아직 돌고 있다는 신호다. 이 신호가 이어지면 진전이다.',
    '정체로 불렸어도 "마지막 수행원 이벤트"가 아직 결과가 돌아오지 않은 도구 호출이고 오래 걸릴 만한 명령(설치·빌드·테스트·브라우저 실행)이면 KEEP으로 기다린다. 생성 중 신호가 꺼진 수행원은 긴 출력을 쓰는 동안 조용할 수 있으니 첫 정체는 KEEP으로 한 번 기다린다.',
    '기다리는 것은 그 일에 걸릴 만한 시간까지다(직전 관제에서 이미 기다렸다면 더 엄격하게 본다). 침묵이 그 시간을 넘겼거나, 경과가 마일스톤 상한을 넘겼거나, 생성 중 신호가 켜진 수행원이 실행 중인 호출 없이 조용하면 ABORT다.',
    '`[running]`의 경과가 그 명령에 걸릴 만한 시간을 한참 넘겼으면(끝나지 않는 서버·대기 명령) STEER로 멈추게 하고 다른 방법을 지정한다.',
    '진행 중이지만 브리프의 nonGoals나 완료 기준 밖으로 새면 STEER.',
    'steerMessage는 수행원에게 그대로 전달되는 명령문. 무엇을 멈추고 무엇을 대신 하라고 1~3문장으로 쓴다.',
    '이미 한 지시를 반복하지 않는다.',
    '근거 없는 ABORT를 내지 않는다. "더 열심히" 같은 지시를 쓰지 않는다. 애매함을 피하려고 ESCALATE를 쓰지 않는다(위험 신호일 때만).',
    '주인 답변 이력을 먼저 본다. 주인이 이미 확인하고 진행을 고른 위험 신호는 같은 이유로 다시 ESCALATE하지 않는다(새로운 위험일 때만 올린다). 주인의 메모·지시와 어긋나게 가고 있으면 STEER로 바로잡는다.',
  ], 'MonitorDecision', SCHEMA),

  buildUserMessage(ctx) {
    const { state, observation } = ctx;
    const milestone = state.plan?.milestones[state.milestoneIndex];
    return [
      section('호출 사유', ctx.purpose === 'stall'
        ? `정체 감지: ${state.limits.stallPolls}번의 관찰(stallPolls) 동안 새 커밋·새 파일·새 로그가 없었다.`
        : '정기 관제.'),
      section('브리프', renderBrief(state.brief)),
      section('현재 마일스톤', milestone
        ? `${milestone.id} ${milestone.title} (수행원 ${milestone.worker}, 시도 ${state.attempt}, 상한 ${milestone.maxMinutes}분)\n지시서:\n${milestone.order}\n완료 조건:\n${bullets(milestone.doneWhen)}`
        : '(없음)'),
      section('관찰', observation ? [
        `경과: ${observation.elapsedMinutes}분`,
        `지난 관제 이후 새 커밋: ${observation.newCommits}개`,
        `변경 파일: ${observation.filesTouched}개`,
        `같은 오류 서명 반복: ${observation.errorRepeats}회`,
        `진전 없는 관찰 연속: ${observation.stallCount}회 (stallPolls ${state.limits.stallPolls})`,
        `마지막 수행원 이벤트 이후 침묵: 약 ${observation.silentSeconds}초`,
        `생성 중 신호(\`[writing]\`): ${observation.streamsWriting ? '켜짐 — 긴 출력을 쓰는 동안에도 신호가 온다' : '꺼짐 — 긴 출력을 쓰는 동안 조용할 수 있다'}`,
      ] : '(관찰 없음)'),
      section('지난 관제 이후 수행원 이벤트', observation?.lines ?? ''),
      section('마지막 수행원 이벤트 (최근 3줄)', observation?.lastEvents ?? ''),
      section('직전 관제 판정', state.monitor ? `${state.monitor.action} — ${state.monitor.reason}` : ''),
      section('이미 내린 지시 (반복 금지)', bullets(state.steerMessages)),
      ...(state.plan?.changes && state.plan.changes.length > 0 ? [section('중재로 덧붙은 지시 (수행원이 받은 것)', bullets(state.plan.changes))] : []),
      section('주인 답변 이력', renderAnswers(state)),
      section('상한 사용량', `지시 ${state.steers}/${state.limits.maxSteersPerMilestone}, 중단 ${state.aborts}/${state.limits.maxAbortsPerMilestone}`),
    ].join('\n\n');
  },

  validate(json, ctx) {
    const o = obj(json, '$');
    const action = oneOf(o.action, '$.action', ACTIONS);
    const evidence = strList(o.evidence ?? [], '$.evidence', action === 'KEEP' ? 0 : 1);
    let steerMessage: string | null = null;
    if (action === 'STEER') {
      steerMessage = str(o.steerMessage, '$.steerMessage');
      const key = normalizeText(steerMessage);
      if (ctx.state.steerMessages.some((given) => normalizeText(given) === key)) {
        throw new SchemaError('$.steerMessage', '이미 내린 지시와 같음 — 다른 방법을 지정해야 함');
      }
    }
    return { action, reason: str(o.reason, '$.reason'), evidence, steerMessage };
  },

  summarize(decision) {
    return `${decision.action} (${decision.reason})`;
  },
};
