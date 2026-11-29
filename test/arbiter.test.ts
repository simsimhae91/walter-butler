import assert from 'node:assert/strict';
import test from 'node:test';
import { arbiter, enforceArbiter } from '../src/butlers/index.js';
import { SchemaError } from '../src/butlers/contract.js';
import { reduce } from '../src/orchestrator/reducer.js';
import type { ArbitrationRuling, GoalState } from '../src/types.js';
import { at, created, ctxFor, feed, finished, fx, kinds, reported, runningState } from './helpers/tmp.js';

/** 착수 전 레드팀이 name 픽스처를 낸 직후(ARBITRATE_PRE) 상태. */
function preConflict(name: string, limits = {}): GoalState {
  return feed([
    created(limits),
    reported('intent', 'brief', fx('brief')),
    reported('strategy', 'plan', fx('plan')),
    reported('redteam', 'pre', fx(name)),
  ]).state;
}

function postConflict(name = 'redteam-post-warn'): GoalState {
  const running = runningState();
  return feed([finished(running), reported('redteam', 'post', fx(name), 21)], running).state;
}

test('완료 조건 위반(레드팀 BLOCK) + 진행 권고(PROCEED) → 위반 쪽으로 판정을 바꾼다', () => {
  const state = preConflict('redteam-pre-block');
  assert.equal(state.phase, 'ARBITRATE_PRE');
  const proceed = arbiter.validate(fx('arbiter-proceed'), ctxFor(state, 'pre'));
  const enforced = enforceArbiter(proceed, ctxFor(state, 'pre'));
  assert.equal(enforced.ruling, 'REVISE_PLAN');
  assert.match(enforced.basis, /c1/);
  assert.ok(enforced.enforced && enforced.enforced.length > 0);

  const block = { ...fx('redteam-post-warn'), verdict: 'BLOCK' };
  const post = feed([finished(runningState()), reported('redteam', 'post', block, 21)], runningState()).state;
  const fixed = enforceArbiter(arbiter.validate(fx('arbiter-proceed'), ctxFor(post, 'post')), ctxFor(post, 'post'));
  assert.equal(fixed.ruling, 'ORDER_FIX');
  assert.ok(fixed.changes.length > 0);
});

test('변경을 붙인 진행(PROCEED_WITH_CHANGES)과 WARN은 그대로 둔다', () => {
  const block = preConflict('redteam-pre-block');
  const withChanges = arbiter.validate(fx('arbiter-proceed-with-changes'), ctxFor(block, 'pre'));
  assert.equal(enforceArbiter(withChanges, ctxFor(block, 'pre')).ruling, 'PROCEED_WITH_CHANGES');
  const warn = preConflict('redteam-pre-warn');
  assert.equal(enforceArbiter(arbiter.validate(fx('arbiter-proceed'), ctxFor(warn, 'pre')), ctxFor(warn, 'pre')).ruling, 'PROCEED');
});

test('같은 충돌 2회 → ASK_OWNER (엔진이 만든 질문, 선택지마다 갈 곳이 있다)', () => {
  // 재계획했는데 레드팀이 같은 지적을 다시 냈다
  let state = preConflict('redteam-pre-warn');
  assert.equal(state.conflictRepeats, 0);
  state = feed([
    reported('arbiter', 'pre', fx('arbiter-revise-plan'), 5),
    reported('strategy', 'replan', fx('plan-revised'), 6),
    reported('redteam', 'pre', fx('redteam-pre-warn'), 7),
  ], state).state;
  assert.equal(state.phase, 'ARBITRATE_PRE');
  assert.equal(state.conflictRepeats, 1);
  const ruling = enforceArbiter(arbiter.validate(fx('arbiter-revise-plan'), ctxFor(state, 'pre')), ctxFor(state, 'pre'));
  assert.equal(ruling.ruling, 'ASK_OWNER');
  assert.deepEqual(ruling.question?.options.map((o) => o.action), ['replan', 'start', 'stop']);
  const asked = reduce(state, reported('arbiter', 'pre', ruling, 8));
  assert.equal(asked.state.phase, 'AWAITING_OWNER');
  const start = reduce(asked.state, { type: 'OWNER_ANSWERED', at: at(60), questionId: asked.state.pendingQuestion?.id ?? '', choiceId: '2', note: null });
  assert.equal(start.state.phase, 'RUNNING');
  assert.deepEqual(kinds(start.effects), ['startWorker']);
});

test('마감 직전에도 같은 지적이 되풀이되면 주인에게 묻는다', () => {
  let state = postConflict();
  state = feed([reported('arbiter', 'post', fx('arbiter-order-fix'), 22)], state).state;
  assert.equal(state.phase, 'RUNNING');
  assert.equal(state.attempt, 2);
  state = feed([finished(state, 30), reported('redteam', 'post', fx('redteam-post-warn'), 31)], state).state;
  assert.equal(state.conflictRepeats, 1);
  const ruling = enforceArbiter(arbiter.validate(fx('arbiter-order-fix'), ctxFor(state, 'post')), ctxFor(state, 'post'));
  assert.equal(ruling.ruling, 'ASK_OWNER');
  assert.deepEqual(ruling.question?.options.map((o) => o.action), ['fix', 'toGate', 'stop']);
});

test('주인이 방금 직접 답했으면 엔진은 판정을 바꾸지 않는다', () => {
  let state = preConflict('redteam-pre-block');
  state = reduce(state, reported('arbiter', 'pre', arbiter.validate(fx('arbiter-ask-owner'), ctxFor(state, 'pre')), 5)).state;
  assert.equal(state.phase, 'AWAITING_OWNER');
  assert.equal(state.pendingQuestion?.kind, 'arbiter');
  const answered = reduce(state, { type: 'OWNER_ANSWERED', at: at(60), questionId: state.pendingQuestion?.id ?? '', choiceId: '2', note: '원안대로' });
  assert.equal(answered.state.phase, 'ARBITRATE_PRE');
  assert.deepEqual(answered.effects, [{ kind: 'invokeButler', role: 'arbiter', purpose: 'pre' }]);
  const ctx = ctxFor(answered.state, 'pre');
  assert.equal(enforceArbiter(arbiter.validate(fx('arbiter-proceed'), ctx), ctx).ruling, 'PROCEED');
});

test('REVISE_PLAN이 재계획 상한을 넘으면 리듀서가 주인 질문으로 바꾼다', () => {
  let state = preConflict('redteam-pre-warn', { maxPlanRevisions: 1 });
  const first = reduce(state, reported('arbiter', 'pre', fx('arbiter-revise-plan'), 5));
  assert.equal(first.state.phase, 'PLAN');
  assert.equal(first.state.planRevisions, 1);
  assert.deepEqual(first.effects, [{ kind: 'invokeButler', role: 'strategy', purpose: 'replan' }]);
  state = feed([reported('strategy', 'replan', fx('plan-revised'), 6), reported('redteam', 'pre', fx('redteam-pre-block'), 7)], first.state).state;
  const second = reduce(state, reported('arbiter', 'pre', fx('arbiter-revise-plan'), 8));
  assert.equal(second.state.phase, 'AWAITING_OWNER');
  assert.equal(second.state.planRevisions, 1);
  assert.deepEqual(second.state.pendingQuestion?.options.map((o) => o.action), ['start', 'replan', 'stop']);
  assert.match(second.state.pendingQuestion?.question ?? '', /재계획/);
});

test('중재 출력 계약: 근거에 완료 기준 id가 없거나, 착수 전에 ORDER_FIX를 내면 거부', () => {
  const state = preConflict('redteam-pre-warn');
  const noBasis = { ...fx('arbiter-proceed'), basis: '둘 다 좋다' };
  assert.throws(() => arbiter.validate(noBasis, ctxFor(state, 'pre')), SchemaError);
  assert.throws(() => arbiter.validate(fx('arbiter-order-fix'), ctxFor(state, 'pre')), SchemaError);
  assert.throws(() => arbiter.validate({ ...fx('arbiter-ask-owner'), question: null }, ctxFor(state, 'pre')), SchemaError);
  const ok = arbiter.validate(fx('arbiter-ask-owner'), ctxFor(state, 'pre')) as ArbitrationRuling;
  assert.deepEqual(ok.question?.options.map((o) => o.id), ['1', '2', '3']);
});

test('STOP 판정 → BLOCKED, 착수 전 PROCEED_WITH_CHANGES는 계획에 변경을 덧붙여 착수', () => {
  const state = preConflict('redteam-pre-warn');
  const stopped = reduce(state, reported('arbiter', 'pre', fx('arbiter-stop'), 5));
  assert.equal(stopped.state.phase, 'BLOCKED');
  assert.deepEqual(kinds(stopped.effects), ['writeReport', 'finish']);
  const changed = reduce(state, reported('arbiter', 'pre', fx('arbiter-proceed-with-changes'), 5));
  assert.equal(changed.state.phase, 'RUNNING');
  assert.equal(changed.state.plan?.changes?.length, 2);
  assert.deepEqual(kinds(changed.effects), ['startWorker']);
});
