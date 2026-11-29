import assert from 'node:assert/strict';
import test from 'node:test';
import { gate, monitor } from '../src/butlers/index.js';
import { SchemaError } from '../src/butlers/contract.js';
import { composeOrder } from '../src/orchestrator/effects.js';
import { reduce } from '../src/orchestrator/reducer.js';
import { Store } from '../src/store.js';
import type { GoalState, Milestone } from '../src/types.js';
import { at, ctxFor, feed, finished, fx, kinds, progress, reported, runningState } from './helpers/tmp.js';

const stalls = (state: GoalState, count: number): GoalState => {
  let next = state;
  for (let i = 0; i < count; i++) next = reduce(next, progress(next, { seconds: 100 + i })).state;
  return next;
};

test('진전이 있는 관찰 4번째마다 정기 관제를 부른다', () => {
  let state = runningState();
  for (let i = 1; i <= 3; i++) {
    const step = reduce(state, progress(state, { commits: 1, seconds: i }));
    assert.deepEqual(step.effects, []);
    state = step.state;
  }
  const fourth = reduce(state, progress(state, { commits: 1, seconds: 4 }));
  assert.deepEqual(fourth.effects, [{ kind: 'invokeButler', role: 'monitor', purpose: 'tick' }]);
  assert.equal(fourth.state.monitorRounds, 4);
  assert.equal(fourth.state.lastProgressAt, at(4));
});

test('진전 0이 6번 이어지면 3번 집사에게 넘기고, ABORT면 중단 + 같은 마일스톤 재발주', () => {
  let state = runningState();
  for (let i = 1; i <= 5; i++) {
    const step = reduce(state, progress(state, { seconds: i }));
    assert.deepEqual(step.effects, [], `${i}번째는 아직 관제를 부르지 않는다`);
    state = step.state;
  }
  const sixth = reduce(state, progress(state, { seconds: 6 }));
  assert.equal(sixth.state.stallCount, 6);
  assert.deepEqual(sixth.effects, [{ kind: 'invokeButler', role: 'monitor', purpose: 'stall' }]);
  const aborted = reduce(sixth.state, reported('monitor', 'stall', fx('monitor-abort'), 7));
  assert.equal(aborted.state.phase, 'RUNNING');
  assert.equal(aborted.state.aborts, 1);
  assert.equal(aborted.state.attempt, 1, '재시도는 시도 횟수를 올리지 않는다');
  assert.deepEqual(aborted.effects.map((e) => (e.kind === 'startWorker' ? `start:${e.reason}` : e.kind === 'stopWorker' ? `stop:${e.reason}` : e.kind)), ['stop:abort', 'start:retry']);
  assert.notEqual(aborted.state.currentRun?.runId, sixth.state.currentRun?.runId);
  assert.equal(aborted.state.stallCount, 0);
});

test('리듀서는 정체만으로 직접 중단하지 않는다: 3번이 KEEP이면 계속 돈다', () => {
  const stalled = stalls(runningState(), 6);
  const kept = reduce(stalled, reported('monitor', 'stall', fx('monitor-keep'), 200));
  assert.equal(kept.state.phase, 'RUNNING');
  assert.deepEqual(kept.effects, []);
  assert.equal(kept.state.stallCount, 0);
});

test('STEER 3회 뒤 4번째는 주인 질문으로 바뀐다', () => {
  let state = runningState();
  for (let i = 1; i <= 3; i++) {
    const decision = { ...fx('monitor-steer'), steerMessage: `지시 ${i}: 다른 방법으로` };
    const step = reduce(state, reported('monitor', 'tick', decision, i));
    assert.deepEqual(step.effects, [{ kind: 'steerWorker', message: `지시 ${i}: 다른 방법으로` }]);
    state = step.state;
  }
  assert.equal(state.steers, 3);
  assert.equal(state.steerMessages.length, 3);
  const fourth = reduce(state, reported('monitor', 'tick', { ...fx('monitor-steer'), steerMessage: '지시 4' }, 4));
  assert.equal(fourth.state.phase, 'AWAITING_OWNER');
  assert.equal(fourth.state.steers, 3);
  assert.deepEqual(fourth.effects[0], { kind: 'stopWorker', reason: 'owner' });
  assert.equal(fourth.effects[1]?.kind, 'askOwner');
  // '한 번 더'를 고르면 딱 1회의 여유가 생긴다
  const more = reduce(fourth.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: fourth.state.pendingQuestion?.id ?? '', choiceId: '1', note: null });
  assert.equal(more.state.phase, 'RUNNING');
  assert.equal(more.state.steers, 3, '"한 번 더"는 다시 띄우는 그 한 번뿐이다. 상한을 되돌리지 않는다');
  assert.ok(more.state.steerMessages.includes('지시 4'), '카드가 약속한 새 지시가 다음 지시서에 들어간다');
  const fifth = reduce(more.state, reported('monitor', 'tick', { ...fx('monitor-steer'), steerMessage: '지시 5' }, 70));
  assert.equal(fifth.state.phase, 'AWAITING_OWNER', '또 어긋나면 또 묻는다');
});

test('ABORT가 상한(2회)을 넘으면 주인에게 방향을 묻는다', () => {
  let state = runningState();
  for (let i = 1; i <= 2; i++) state = reduce(state, reported('monitor', 'stall', fx('monitor-abort'), i)).state;
  assert.equal(state.aborts, 2);
  const third = reduce(state, reported('monitor', 'stall', fx('monitor-abort'), 3));
  assert.equal(third.state.phase, 'AWAITING_OWNER');
  assert.deepEqual(kinds(third.effects), ['stopWorker', 'askOwner']);
  assert.deepEqual(third.state.pendingQuestion?.options.map((o) => o.action), ['replan', 'retry', 'stop']);
  const once = reduce(third.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: third.state.pendingQuestion?.id ?? '', choiceId: '2', note: null });
  assert.deepEqual([once.state.phase, once.state.aborts], ['RUNNING', 2]);
  const fourth = reduce(once.state, reported('monitor', 'stall', fx('monitor-abort'), 70));
  assert.equal(fourth.state.phase, 'AWAITING_OWNER', '허락받은 한 번 뒤에 또 멈추면 다시 묻는다(슬쩍 한 번 더 돌리지 않는다)');
  const replan = reduce(third.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: third.state.pendingQuestion?.id ?? '', choiceId: '1', note: null });
  assert.equal(replan.state.phase, 'PLAN');
  assert.deepEqual(replan.effects, [{ kind: 'invokeButler', role: 'strategy', purpose: 'replan' }]);
});

test('ESCALATE → 수행원을 멈추고(owner) 주인에게 올린다. 기본 선택지는 없다', () => {
  const state = runningState();
  const escalated = reduce(state, reported('monitor', 'tick', fx('monitor-escalate'), 5));
  assert.equal(escalated.state.phase, 'AWAITING_OWNER');
  assert.deepEqual(escalated.effects[0], { kind: 'stopWorker', reason: 'owner' });
  const question = escalated.state.pendingQuestion;
  assert.equal(question?.kind, 'monitor');
  assert.equal(question?.defaultOptionId, null);
  assert.match(question?.question ?? '', /push --force/);
  assert.equal(escalated.state.currentRun, null);
});

test('같은 오류 서명 3회면 주기를 기다리지 않고 관제를 부른다(서명당 한 번)', () => {
  const state = runningState();
  const calm = reduce(state, progress(state, { lines: 2, sig: 'aaaa1111', repeats: 2 }));
  assert.deepEqual(calm.effects, []);
  const alarm = reduce(calm.state, progress(calm.state, { lines: 1, sig: 'aaaa1111', repeats: 3 }));
  assert.deepEqual(alarm.effects, [{ kind: 'invokeButler', role: 'monitor', purpose: 'tick' }]);
  const again = reduce(alarm.state, progress(alarm.state, { lines: 1, sig: 'aaaa1111', repeats: 4 }));
  assert.deepEqual(again.effects, []);
});

test('관제 출력 계약: 이미 한 지시의 반복, 근거 없는 ABORT, 지시문 없는 STEER를 거부한다', () => {
  let state = runningState();
  state = feed([reported('monitor', 'tick', fx('monitor-steer'), 1)], state).state;
  assert.throws(() => monitor.validate(fx('monitor-steer'), ctxFor(state, 'tick')), SchemaError);
  assert.throws(() => monitor.validate({ ...fx('monitor-abort'), evidence: [] }, ctxFor(state, 'stall')), SchemaError);
  assert.throws(() => monitor.validate({ ...fx('monitor-steer'), steerMessage: null }, ctxFor(state, 'tick')), SchemaError);
  assert.throws(() => monitor.validate({ ...fx('monitor-keep'), action: 'PAUSE' }, ctxFor(state, 'tick')), SchemaError);
  const keep = monitor.validate({ ...fx('monitor-keep'), steerMessage: '쓸데없는 값' }, ctxFor(state, 'tick'));
  assert.equal(keep.steerMessage, null);
});

test('관제 프롬프트: 커밋이 없다는 것만으로는 정체가 아니고, 정체로 불려도 돌고 있는 긴 명령은 기다린다', () => {
  const prompt = monitor.systemPrompt;
  assert.ok(prompt.includes('진전이 stallPolls 동안 없으면 ABORT.'), '§13의 문장은 그대로 둔다');
  assert.ok(prompt.includes('커밋이 없다는 것만으로는 정체가 아니다'));
  assert.ok(prompt.includes('아직 결과가 돌아오지 않은 도구 호출'));
  assert.ok(prompt.includes('`[running]`'));
  const state = runningState();
  const message = monitor.buildUserMessage(ctxFor(state, 'stall', {
    observation: {
      milestoneId: 'm1', elapsedMinutes: 9, newCommits: 0, filesTouched: 4, errorRepeats: 0, stallCount: 6, lines: '',
      lastEvents: '[tool] Bash: npx playwright test onboarding', silentSeconds: 95, streamsWriting: true, lastDecision: '',
    },
  }));
  assert.match(message, /마지막 수행원 이벤트 이후 침묵: 약 95초/);
  assert.match(message, /## 마지막 수행원 이벤트 \(최근 3개\)\n\[tool\] Bash: npx playwright test onboarding/);
  assert.match(message, /생성 중 신호\(`\[writing\]`\): 켜짐/);
  assert.match(message, /## 직전 관제 판정 \(이 실행에서\)\n\(없음\)/);
});

test('주인이 실행 중에 넣은 지시는 마일스톤이 바뀌어도 남는다: 다음 수행원 지시서와 집사 프롬프트에 실린다', () => {
  const said = 'TypeScript 말고 순수 JS로만 써라';
  const store = new Store('/tmp/repo');
  let state = reduce(runningState(), { type: 'OWNER_STEER', at: at(3), text: said }).state;
  assert.deepEqual(state.steerMessages, [said]);
  // 같은 마일스톤 안에서는 "이미 받은 지시"에 한 번만 나온다
  const m1 = state.plan?.milestones[0] as Milestone;
  const retry = composeOrder(state, m1, 'retry', state.currentRun?.runId ?? '', store).prompt;
  assert.match(retry, new RegExp(`## 이미 받은 지시 \\(다시 어기지 말 것\\)\\n- ${said}`));
  assert.ok(!retry.includes('## 주인이 직접 한 말'));

  state = feed([
    finished(state), reported('redteam', 'post', fx('redteam-post-pass'), 21), reported('gate', 'milestone', fx('gate-pass-m1'), 22),
  ], state).state;
  assert.equal(state.currentRun?.milestoneId, 'm2');
  assert.deepEqual(state.steerMessages, [], '3번 집사의 궤도 수정은 마일스톤 단위라 비운다');
  assert.deepEqual(state.ownerSteers?.map((s) => [s.milestoneId, s.text]), [['m1', said]], '주인의 지시는 목표 전체에 남는다');
  const m2 = state.plan?.milestones[1] as Milestone;
  const next = composeOrder(state, m2, 'work', state.currentRun?.runId ?? '', store).prompt;
  assert.match(next, new RegExp(`## 주인이 직접 한 말[^\\n]*\\n- 실행 중 지시\\(m1\\): ${said}`));
  // 집사도 안다: 주인이 방향을 바꿨는데 계획 문구만 보고 반려하거나 되묻지 않게
  assert.match(gate.buildUserMessage(ctxFor(state, 'milestone')), new RegExp(`## 주인 답변 이력\\n- 실행 중 지시\\(m1\\): ${said}`));
  assert.match(monitor.buildUserMessage(ctxFor(state, 'tick')), new RegExp(`## 주인 답변 이력\\n- 실행 중 지시\\(m1\\): ${said}`));
});
