import assert from 'node:assert/strict';
import test from 'node:test';
import { IllegalTransitionError, reduce } from '../src/orchestrator/reducer.js';
import { intent } from '../src/butlers/index.js';
import type { GoalState, OwnerQuestion, TaskBrief, WalterEvent } from '../src/types.js';
import { RESULT, at, created, ctxFor, feed, finished, fx, kinds, progress, reported, runningState } from './helpers/tmp.js';

/** 1번 집사 검증기를 거친 '질문 있는 브리프'(선택지 id가 매겨진 상태). */
const briefWithQuestion = (): TaskBrief => intent.validate(fx('brief-question'), ctxFor(reduce(null, created()).state, 'brief'));

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

test('GOAL_CREATED → INTAKE, 1번 집사를 부른다', () => {
  const { state, effects } = reduce(null, created());
  assert.equal(state.phase, 'INTAKE');
  assert.equal(state.seq, 1);
  assert.deepEqual(effects, [{ kind: 'invokeButler', role: 'intent', purpose: 'brief' }]);
  assert.equal(state.reportPath, '/tmp/repo/.walter/goals/g-20261129-1700-test/REPORT.md');
});

test('상태가 없을 때 GOAL_CREATED가 아니면 예외', () => {
  assert.throws(() => reduce(null, { type: 'TICK', at: at(1) }), IllegalTransitionError);
});

test('정의에 없는 조합(INTAKE + WORKER_PROGRESS)은 무시하지 않고 예외', () => {
  const { state } = reduce(null, created());
  const event: WalterEvent = { type: 'WORKER_PROGRESS', at: at(2), runId: 'r', newCommits: 1, filesTouched: 1, newLines: 1, errorSignature: null, errorRepeats: 0 };
  assert.throws(() => reduce(state, event), (err: unknown) => err instanceof IllegalTransitionError && err.phase === 'INTAKE' && err.eventType === 'WORKER_PROGRESS');
  assert.throws(() => reduce(state, created()), IllegalTransitionError);
});

test('PLAN을 지나는 이벤트 3개: seq가 1씩 늘고 원본 상태는 바뀌지 않는다', () => {
  const events = [created(), reported('intent', 'brief', fx('brief')), reported('strategy', 'plan', fx('plan'))];
  const phases = ['INTAKE', 'PLAN', 'PRE_REDTEAM'];
  let state: GoalState | null = null;
  events.forEach((event, index) => {
    const before = state ? JSON.stringify(state) : null;
    if (state) deepFreeze(state);
    const next = reduce(state, event);
    assert.equal(next.state.seq, index + 1);
    assert.equal(next.state.phase, phases[index]);
    if (state) assert.equal(JSON.stringify(state), before);
    assert.notEqual(next.state, state);
    state = next.state;
  });
});

test('같은 이벤트를 다시 넣으면 같은 상태가 나온다(재생 가능)', () => {
  const events = [created(), reported('intent', 'brief', fx('brief')), reported('strategy', 'plan', fx('plan')), reported('redteam', 'pre', fx('redteam-pre-pass'))];
  assert.deepEqual(feed(events).state, feed(events).state);
  assert.equal(feed(events).state.currentRun?.runId, 'r0004-m1-work');
});

test('AWAITING_OWNER → OWNER_ANSWERED → resumeTo로 돌아가 resumeEffect를 낸다', () => {
  const asked = feed([created(), reported('intent', 'brief', briefWithQuestion())]);
  assert.equal(asked.state.phase, 'AWAITING_OWNER');
  assert.equal(asked.state.resumeTo, 'INTAKE');
  assert.deepEqual(kinds(asked.effects), ['askOwner']);
  const question = asked.state.pendingQuestion;
  assert.ok(question && /^q-[0-9a-f]{8}$/.test(question.id));
  const answered = reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: question.id, choiceId: '2', note: '홈 폴더로' });
  assert.equal(answered.state.phase, 'INTAKE');
  assert.equal(answered.state.pendingQuestion, null);
  assert.deepEqual(answered.effects, [{ kind: 'invokeButler', role: 'intent', purpose: 'brief' }]);
  assert.deepEqual(answered.state.ownerAnswers.map((a) => [a.choiceId, a.note]), [['2', '홈 폴더로']]);
});

test('질문이 여러 개면 한 번에 올리고, 답이 다 모일 때까지 기다린다(순서 무관)', () => {
  const brief = briefWithQuestion();
  const base = brief.openQuestions[0] as OwnerQuestion;
  const two = { ...brief, openQuestions: [base, { ...base, question: 'done 명령도 넣을까요?' }] };
  const asked = feed([created(), reported('intent', 'brief', two)]);
  assert.deepEqual(kinds(asked.effects), ['askOwner', 'askOwner']);
  const [first, second] = [asked.state.pendingQuestion, asked.state.questionQueue[0]];
  assert.ok(first && second && first.id !== second.id);
  const one = reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(30), questionId: second.id, choiceId: '1', note: null });
  assert.equal(one.state.phase, 'AWAITING_OWNER');
  assert.equal(one.state.pendingQuestion?.id, first.id);
  assert.deepEqual(one.effects, []);
  const both = reduce(one.state, { type: 'OWNER_ANSWERED', at: at(40), questionId: first.id, choiceId: '1', note: null });
  assert.equal(both.state.phase, 'INTAKE');
  assert.throws(() => reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(30), questionId: 'q-deadbeef', choiceId: '1', note: null }), IllegalTransitionError);
});

test('질문 한도를 다 쓰면 더 묻지 않고 가정으로 적은 뒤 계획으로 간다', () => {
  let state = feed([created({ maxBriefQuestions: 1 }), reported('intent', 'brief', briefWithQuestion())]).state;
  state = reduce(state, { type: 'OWNER_ANSWERED', at: at(30), questionId: state.pendingQuestion?.id ?? '', choiceId: '1', note: null }).state;
  const again = reduce(state, reported('intent', 'brief', briefWithQuestion(), 40));
  assert.equal(again.state.phase, 'PLAN');
  assert.deepEqual(again.state.brief?.openQuestions, []);
  assert.ok(again.state.brief?.assumptions.some((a) => a.includes('질문 한도')));
  assert.deepEqual(again.effects, [{ kind: 'invokeButler', role: 'strategy', purpose: 'plan' }]);
});

test('RUNNING + TICK(시작 5시간 뒤) → 수행원 중단(budget) + 주인 질문', () => {
  const state = runningState();
  const calm = reduce(state, { type: 'TICK', at: at(60) });
  assert.equal(calm.state.phase, 'RUNNING');
  assert.deepEqual(calm.effects, []);
  const late = reduce(state, { type: 'TICK', at: at(5 * 3600) });
  assert.equal(late.state.phase, 'AWAITING_OWNER');
  assert.equal(late.state.pendingQuestion?.kind, 'budget');
  assert.deepEqual(late.effects[0], { kind: 'stopWorker', reason: 'budget' });
  assert.equal(late.effects[1]?.kind, 'askOwner');
  // '시간을 더 준다'를 고르면 상한이 늘고 같은 마일스톤을 다시 맡긴다
  const more = reduce(late.state, { type: 'OWNER_ANSWERED', at: at(5 * 3600 + 60), questionId: late.state.pendingQuestion?.id ?? '', choiceId: '1', note: null });
  assert.equal(more.state.phase, 'RUNNING');
  assert.equal(more.state.limits.maxWallClockMs, state.limits.maxWallClockMs * 1.25);
  assert.deepEqual(kinds(more.effects), ['startWorker']);
});

test('주인을 기다린 시간은 시간 상한에서 뺀다', () => {
  const asked = feed([created(), reported('intent', 'brief', briefWithQuestion())]).state;
  const answered = reduce(asked, { type: 'OWNER_ANSWERED', at: at(1 + 10 * 3600), questionId: asked.pendingQuestion?.id ?? '', choiceId: '1', note: null }).state;
  assert.equal(answered.budgetStartedAt, at(10 * 3600));
});

test('집사 실패 → BLOCKED(보고서·코드 4), resume하면 그 단계의 집사를 다시 부른다', () => {
  const planning = feed([created(), reported('intent', 'brief', fx('brief'))]).state;
  const failed = reduce(planning, { type: 'BUTLER_FAILED', at: at(5), role: 'strategy', purpose: 'plan', error: '스키마 검증 실패' });
  assert.equal(failed.state.phase, 'BLOCKED');
  assert.equal(failed.state.resumeTo, 'PLAN');
  assert.match(failed.state.blockedReason ?? '', /strategy/);
  assert.deepEqual(failed.effects, [{ kind: 'writeReport', scope: 'blocked' }, { kind: 'finish', code: 4 }]);
  const resumed = reduce(failed.state, { type: 'OWNER_RESUME', at: at(100) });
  assert.equal(resumed.state.phase, 'PLAN');
  assert.deepEqual(resumed.effects, [{ kind: 'invokeButler', role: 'strategy', purpose: 'plan' }]);
});

test('수행원을 못 띄우면 BUTLER_FAILED가 아니라 BLOCKED, 사유에 probe detail이 남는다', () => {
  const state = runningState();
  const failed = reduce(state, { type: 'WORKER_ERROR', at: at(5), worker: 'mock', detail: "ENOENT: 실행 파일 'claude'을 찾지 못함" });
  assert.equal(failed.state.phase, 'BLOCKED');
  assert.match(failed.state.blockedReason ?? '', /ENOENT/);
  assert.equal(failed.state.resumeTo, 'RUNNING');
  const resumed = reduce(failed.state, { type: 'OWNER_RESUME', at: at(50) });
  assert.deepEqual(resumed.effects.map((e) => (e.kind === 'startWorker' ? e.reason : e.kind)), ['work'], '한 번도 뜨지 못한 실행은 "재시도"가 아니라 원래 사유로 다시 낸다');
});

test('게이트 PASS: 다음 마일스톤으로 넘어가며 카운터를 초기화하고, 마지막이면 회고 → DONE', () => {
  let state = runningState();
  assert.equal(state.attempt, 1);
  state = feed([finished(state), reported('redteam', 'post', fx('redteam-post-pass'), 21)], state).state;
  assert.equal(state.phase, 'GATE');
  const next = reduce({ ...state, steers: 2, gateRejects: 1 }, reported('gate', 'milestone', fx('gate-pass-m1'), 22));
  assert.equal(next.state.phase, 'RUNNING');
  assert.equal(next.state.milestoneIndex, 1);
  assert.deepEqual([next.state.attempt, next.state.steers, next.state.gateRejects, next.state.aborts], [1, 0, 0, 0]);
  assert.deepEqual(kinds(next.effects), ['writeReport', 'startWorker']);
  assert.equal(next.state.completed.length, 1);
  assert.equal(next.state.gate, null, '지난 마일스톤의 게이트 판정은 다음 마일스톤으로 새지 않는다');
  assert.equal(next.state.completed[0]?.gate?.verdict, 'PASS');
  const last = feed([finished(next.state, 30), reported('redteam', 'post', fx('redteam-post-pass'), 31), reported('gate', 'milestone', fx('gate-pass-m2'), 32)], next.state);
  assert.equal(last.state.phase, 'RETRO');
  assert.deepEqual(last.effects, [{ kind: 'writeReport', scope: 'final' }, { kind: 'invokeButler', role: 'retro', purpose: 'retro' }]);
  const done = reduce(last.state, reported('retro', 'retro', fx('retro'), 33));
  assert.equal(done.state.phase, 'DONE');
  assert.deepEqual(kinds(done.effects), ['updateProfile', 'writeReport', 'finish']);
  const feedback = reduce(done.state, { type: 'OWNER_FEEDBACK', at: at(99), text: '이건 빼줘: 콘솔 로그' });
  assert.equal(feedback.state.phase, 'RETRO');
  assert.deepEqual(feedback.effects, [{ kind: 'invokeButler', role: 'retro', purpose: 'feedback' }]);
});

test('게이트 REJECT: 상한 안에서는 재작업, 상한을 넘으면 주인에게 묻고 "받아들인다"는 주인만 고를 수 있다', () => {
  let state = runningState({ maxGateRejects: 1 });
  state = feed([finished(state), reported('redteam', 'post', fx('redteam-post-pass'), 21)], state).state;
  const reject = { ...fx('gate-reject-m2'), milestoneId: 'm1' };
  const first = reduce(state, reported('gate', 'milestone', reject, 22));
  assert.equal(first.state.phase, 'RUNNING');
  assert.deepEqual([first.state.gateRejects, first.state.attempt], [1, 2]);
  assert.deepEqual(first.effects.map((e) => (e.kind === 'startWorker' ? e.reason : e.kind)), ['rework']);
  state = feed([finished(first.state, 30), reported('redteam', 'post', fx('redteam-post-pass'), 31)], first.state).state;
  const second = reduce(state, reported('gate', 'milestone', reject, 32));
  assert.equal(second.state.phase, 'AWAITING_OWNER');
  assert.equal(second.state.pendingQuestion?.kind, 'gate');
  assert.deepEqual(second.state.pendingQuestion?.options.map((o) => o.action), ['rework', 'accept', 'stop']);
  // "한 번 더"는 딱 그 한 번이다: 다시 반려되면 또 묻는다(상한을 슬쩍 늘리지 않는다)
  const once = reduce(second.state, { type: 'OWNER_ANSWERED', at: at(90), questionId: second.state.pendingQuestion?.id ?? '', choiceId: '1', note: null });
  assert.deepEqual([once.state.phase, once.state.gateRejects, once.state.attempt], ['RUNNING', 1, 3]);
  const third = feed([finished(once.state, 100), reported('redteam', 'post', fx('redteam-post-pass'), 101), reported('gate', 'milestone', reject, 102)], once.state);
  assert.equal(third.state.phase, 'AWAITING_OWNER');
  const accepted = reduce(second.state, { type: 'OWNER_ANSWERED', at: at(90), questionId: second.state.pendingQuestion?.id ?? '', choiceId: '2', note: null });
  assert.equal(accepted.state.completed[0]?.acceptedByOwner, true);
  assert.equal(accepted.state.milestoneIndex, 1);
  const stopped = reduce(second.state, { type: 'OWNER_ANSWERED', at: at(90), questionId: second.state.pendingQuestion?.id ?? '', choiceId: '3', note: null });
  assert.equal(stopped.state.phase, 'BLOCKED');
  assert.throws(() => reduce(second.state, { type: 'OWNER_ANSWERED', at: at(90), questionId: second.state.pendingQuestion?.id ?? '', choiceId: null, note: '음' }), IllegalTransitionError);
});

test('주인 지시와 중단 요청: 지시는 수행원에게 전달, 중단은 멈춘 뒤 확인을 받는다', () => {
  const state = runningState();
  const steered = reduce(state, { type: 'OWNER_STEER', at: at(5), text: '테스트부터 써라' });
  assert.deepEqual(steered.effects, [{ kind: 'steerWorker', message: '테스트부터 써라' }]);
  assert.deepEqual([steered.state.inboxCursor, steered.state.steers], [1, 0]);
  const aborted = reduce(steered.state, { type: 'OWNER_ABORT', at: at(6), reason: '그만' });
  assert.equal(aborted.state.phase, 'AWAITING_OWNER');
  assert.deepEqual(kinds(aborted.effects), ['stopWorker', 'askOwner']);
  assert.equal(aborted.state.inboxCursor, 2);
});

test('다른 실행의 진행 보고는 받지 않는다', () => {
  const state = runningState();
  assert.throws(() => reduce(state, { ...progress(state), runId: 'r9999-m1-work' } as WalterEvent), IllegalTransitionError);
  assert.throws(() => reduce(state, { ...finished(state), runId: 'r9999-m1-work' } as WalterEvent), IllegalTransitionError);
});

test('시도 상한에 걸린 질문: 반려 뒤라면 "다시 검수"가 아니라 "받아들인다"를 고르게 한다', () => {
  // 시도 1회만 허용: 첫 반려에서 곧바로 상한에 걸린다
  let state = runningState({ maxAttempts: 1 });
  state = feed([finished(state), reported('redteam', 'post', fx('redteam-post-pass'), 21)], state).state;
  const rejected = reduce(state, reported('gate', 'milestone', { ...fx('gate-reject-m2'), milestoneId: 'm1' }, 22));
  assert.equal(rejected.state.phase, 'AWAITING_OWNER');
  assert.deepEqual(rejected.state.pendingQuestion?.options.map((o) => o.action), ['rework', 'accept', 'stop']);
  assert.match(rejected.state.pendingQuestion?.question ?? '', /1번 시도했습니다\(상한 1회\)/);

  // 중재가 수정을 지시했는데 상한이면: 한 번 더 고치거나, 지금 결과로 문지기에게 넘기거나, 중단
  let post = runningState({ maxAttempts: 1 });
  post = feed([finished(post), reported('redteam', 'post', fx('redteam-post-warn'), 21)], post).state;
  const fix = reduce(post, reported('arbiter', 'post', fx('arbiter-order-fix'), 22));
  assert.deepEqual(fix.state.pendingQuestion?.options.map((o) => o.action), ['fix', 'toGate', 'stop']);
});

test('정해졌지만 아직 뜨지 못한 실행: resume은 같은 실행을 원래 사유로 다시 내고, 뜬 뒤라면 재시도로 낸다', () => {
  const state = runningState();
  assert.equal(state.runStarted, false);
  const again = reduce(state, { type: 'OWNER_RESUME', at: at(50) });
  assert.deepEqual(again.effects, [{ kind: 'startWorker', milestoneId: 'm1', reason: 'work', runId: 'r0004-m1-work' }]);
  assert.equal(again.state.currentRun?.runId, 'r0004-m1-work');

  const started = reduce(state, { type: 'WORKER_STARTED', at: at(5), runId: 'r0004-m1-work' });
  assert.equal(started.state.runStarted, true);
  assert.deepEqual(started.effects, []);
  const retry = reduce(started.state, { type: 'OWNER_RESUME', at: at(50) });
  assert.deepEqual(retry.effects.map((e) => (e.kind === 'startWorker' ? e.reason : e.kind)), ['retry']);
  assert.notEqual(retry.state.currentRun?.runId, 'r0004-m1-work');
  assert.throws(() => reduce(state, { type: 'WORKER_STARTED', at: at(5), runId: 'r9999-m1-work' }), IllegalTransitionError);
  // 진행 보고가 왔다면 뜬 것이다(WORKER_STARTED를 못 남기고 죽은 경우)
  assert.equal(reduce(state, progress(state, { lines: 1 })).state.runStarted, true);
});

test('집사 실패: 피드백 회고가 실패해도 끝난 목표는 DONE으로 남고, 멈춰 있는 목표에서는 정의되지 않은 전이다', () => {
  let state = runningState();
  state = feed([
    finished(state), reported('redteam', 'post', fx('redteam-post-pass'), 21), reported('gate', 'milestone', fx('gate-pass-m1'), 22),
  ], state).state;
  state = feed([
    finished(state, 30), reported('redteam', 'post', fx('redteam-post-pass'), 31), reported('gate', 'milestone', fx('gate-pass-m2'), 32),
    reported('retro', 'retro', fx('retro'), 33),
  ], state).state;
  assert.equal(state.phase, 'DONE');
  const failed = feed([
    { type: 'OWNER_FEEDBACK', at: at(99), text: '이건 빼줘: 콘솔 로그' },
    { type: 'BUTLER_FAILED', at: at(100), role: 'retro', purpose: 'feedback', error: '응답 없음' },
  ], state);
  assert.equal(failed.state.phase, 'DONE', '이미 끝난 일을 BLOCKED로 뒤집지 않는다');
  assert.match(failed.state.blockedReason ?? '', /retro/);
  assert.deepEqual(failed.effects, [{ kind: 'finish', code: 4 }], '완료 보고서를 덮어쓰지 않는다');
  assert.deepEqual(failed.state.ownerFeedback, ['이건 빼줘: 콘솔 로그']);
  const retried = reduce(failed.state, { type: 'OWNER_FEEDBACK', at: at(200), text: '다시' });
  assert.equal(retried.state.blockedReason, null);
  assert.throws(() => reduce(state, { type: 'BUTLER_FAILED', at: at(100), role: 'retro', purpose: 'feedback', error: 'x' }), IllegalTransitionError);
});

test('수행원이 권한에 막혀 커밋도 못 남기고 끝났다면: 레드팀·재계획을 돌리기 전에 바로 주인에게 묻는다', () => {
  const state = runningState();
  const denied = { ...finished(state), result: { ...RESULT, commits: [], permissionDenials: ['Bash: node --test', 'Bash: git commit -m "test"'] } } as WalterEvent;
  const asked = reduce(state, denied);
  assert.equal(asked.state.phase, 'AWAITING_OWNER');
  assert.equal(asked.state.pendingQuestion?.kind, 'permission');
  assert.deepEqual(asked.effects.map((e) => e.kind), ['askOwner'], '집사를 부르지 않는다');
  assert.deepEqual(asked.state.pendingQuestion?.evidence.slice(0, 2), ['Bash: node --test', 'Bash: git commit -m "test"']);
  assert.match(asked.state.pendingQuestion?.options[0]?.consequence ?? '', /\.walter\/config\.json.*adapters\.mock\.extraArgs/);
  assert.deepEqual(asked.state.pendingQuestion?.options.map((o) => o.action), ['retry', 'resume', 'stop']);
  const id = asked.state.pendingQuestion?.id ?? '';
  // 1) 권한을 고친 뒤 다시 맡긴다
  const retry = reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: id, choiceId: '1', note: null });
  assert.deepEqual(retry.effects.map((e) => (e.kind === 'startWorker' ? e.reason : e.kind)), ['retry']);
  // 2) 막힌 채로 검증에 넘긴다
  const onward = reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: id, choiceId: '2', note: null });
  assert.equal(onward.state.phase, 'POST_REDTEAM');
  assert.deepEqual(onward.effects, [{ kind: 'invokeButler', role: 'redteam', purpose: 'post' }]);
  // 거부가 있었어도 커밋까지 해냈다면 평소대로 간다
  const worked = reduce(state, { ...finished(state), result: { ...RESULT, permissionDenials: ['Bash: rm -rf /'] } } as WalterEvent);
  assert.equal(worked.state.phase, 'POST_REDTEAM');
});
