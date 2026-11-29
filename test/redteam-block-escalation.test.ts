import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { main } from '../src/cli.js';
import { UsageError } from '../src/orchestrator.js';
import { START, fx, gitRepo, harness, rm, tmpDir } from './helpers/tmp.js';

const queues = (arbiter: unknown[], extra: Record<string, unknown[]> = {}) => ({
  intent: [fx('brief')],
  strategy: [fx('plan')],
  redteam: [fx('redteam-pre-block'), fx('redteam-post-pass'), fx('redteam-post-pass')],
  arbiter,
  gate: [fx('gate-pass-m1'), fx('gate-pass-m2')],
  retro: [fx('retro')],
  ...extra,
});

test('착수 전 BLOCK → 중재 ASK_OWNER → 코드 3 + 질문 카드 → approve → resume → 변경 반영해 DONE', async () => {
  const h = harness(queues([fx('arbiter-ask-owner'), fx('arbiter-proceed-with-changes')]));
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(asked.code, 3);
    assert.equal(asked.state.phase, 'AWAITING_OWNER');
    assert.equal(asked.state.resumeTo, 'ARBITRATE_PRE');
    const question = asked.state.pendingQuestion;
    assert.ok(question);
    const cardFile = path.join(h.goalDir(asked.state), 'questions', `${question.id}.json`);
    const card = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
    assert.equal(card.question, '계획을 레드팀 지적대로 줄일까요?');
    assert.deepEqual([card.kind, card.chosen, card.note, card.options.length], ['arbiter', null, null, 3]);
    assert.ok(!fs.existsSync(asked.state.reportPath), 'REPORT.md는 아직 없다');
    assert.equal(h.adapter.starts.length, 0, '주인 답 없이 수행원을 띄우지 않는다');

    // §12.2 카드 형식
    const printed = h.out.join('\n');
    assert.match(printed, new RegExp(`── 주인님 결정이 필요합니다 \\(${question.id}\\) ─+`));
    assert.match(printed, /무엇: 계획을 레드팀 지적대로 줄일까요\?\n왜:   이 결정 없이는/);
    assert.match(printed, /근거: redteam f1 .* \/ redteam f2/);
    assert.match(printed, /  1\) 레드팀안 반영 — done 명령을 빼고/);
    assert.match(printed, new RegExp(`다음: walter approve ${question.id} --choose 1`));

    // 답 없이 resume하면 카드만 다시 보여 주고 코드 3
    assert.equal((await h.orch.resume()).code, 3);

    const approved = await h.orch.answer(question.id, '1', '성능 측정은 빼고');
    assert.equal(approved.code, 0);
    assert.equal(approved.state.phase, 'ARBITRATE_PRE');
    assert.deepEqual(JSON.parse(fs.readFileSync(cardFile, 'utf8')).chosen, '1');
    assert.equal(JSON.parse(fs.readFileSync(cardFile, 'utf8')).note, '성능 측정은 빼고');
    assert.equal(h.runner.callsFor('arbiter').length, 1, 'approve만으로는 집사를 부르지 않는다');
    assert.ok(h.out.includes('답을 기록했습니다. 이어서 실행하려면: walter resume'));

    const done = await h.orch.resume();
    assert.equal(done.code, 0);
    assert.equal(done.state.phase, 'DONE');
    assert.deepEqual(done.state.ownerAnswers.map((a) => [a.questionId, a.choiceId, a.note]), [[question.id, '1', '성능 측정은 빼고']]);

    // 주인의 답이 5번 집사에게 닿았고, 계획이 변경 반영본으로 바뀌었다
    const second = h.runner.callsFor('arbiter')[1]?.userMessage ?? '';
    assert.match(second, /질문 "계획을 레드팀 지적대로 줄일까요\?" → 답: 1\) 레드팀안 반영 .* \/ 메모: 성능 측정은 빼고/);
    assert.deepEqual(done.state.plan?.changes, ['node --test 출력에 tests 2 이상, fail 0이 찍혀야 완료로 본다', '검증 명령의 출력을 최종 보고에 그대로 남긴다']);
    assert.match(fs.readFileSync(path.join(h.goalDir(done.state), 'plan.md'), 'utf8'), /## 중재로 덧붙은 지시\n- node --test 출력에 tests 2 이상/);
    assert.match(h.adapter.starts[0]?.prompt ?? '', /## 반드시 반영할 변경 \(중재 결정\)\n- node --test 출력에 tests 2 이상/);
    // 주인의 메모는 5번 집사가 옮겨 적기를 기다리지 않고 수행원 지시서에 그대로 실린다
    for (const order of h.adapter.starts) {
      assert.match(order.prompt, /## 주인이 직접 한 말[^\n]*\n- "계획을 레드팀 지적대로 줄일까요\?" → 1\) 레드팀안 반영 \/ 메모: 성능 측정은 빼고/);
    }
    assert.match(h.runner.callsFor('retro')[0]?.userMessage ?? '', /질문 "계획을 레드팀 지적대로 줄일까요\?" → 답: 1\) 레드팀안 반영 .* \/ 메모: 성능 측정은 빼고/);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m2', 'work']]);

    // 같은 질문을 다시 만들지 않았다
    assert.deepEqual(fs.readdirSync(path.join(h.goalDir(done.state), 'questions')), [`${question.id}.json`]);
    assert.equal(done.state.questionLog.length, 1);
    assert.match(fs.readFileSync(done.state.reportPath, 'utf8'), /중재: pre BLOCK → ASK_OWNER[\s\S]*중재: pre BLOCK → PROCEED_WITH_CHANGES[\s\S]*주인 답변: "계획을 레드팀 지적대로 줄일까요\?" → 1\) 레드팀안 반영/);
  } finally {
    h.cleanup();
  }
});

test('주인이 "중단"을 고르면 5번 집사가 STOP을 내고 BLOCKED(코드 4) + 보고서', async () => {
  const h = harness(queues([fx('arbiter-ask-owner'), fx('arbiter-stop')]));
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    const stopped = await h.orch.answer(asked.state.pendingQuestion?.id ?? '', '3', null, { resume: true });
    assert.equal(stopped.code, 4);
    assert.equal(stopped.state.phase, 'BLOCKED');
    const report = fs.readFileSync(stopped.state.reportPath, 'utf8');
    assert.match(report, /— BLOCKED/);
    assert.match(report, /> 중단 사유: 5번 집사가 중단을 판정했습니다/);
    assert.match(report, /m1 저장소 계층과 테스트 \(미완\)/);
    assert.equal(h.adapter.starts.length, 0);
  } finally {
    h.cleanup();
  }
});

test('BLOCK을 변경 없이 PROCEED로 넘기면 엔진이 재계획으로 바꾼다(완료 조건 위반이 최우선)', async () => {
  const h = harness({
    ...queues([fx('arbiter-proceed')]),
    strategy: [fx('plan'), fx('plan-revised')],
    redteam: [fx('redteam-pre-block'), fx('redteam-pre-pass'), fx('redteam-post-pass'), fx('redteam-post-pass')],
  });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.planRevisions, 1);
    assert.equal(h.runner.callsFor('strategy')[1]?.purpose, 'replan');
    assert.match(h.runner.callsFor('strategy')[1]?.userMessage ?? '', /c1을 검증할 실행 단계가 계획 어디에도 없다/);
    assert.ok(h.out.some((line) => line.startsWith('[5 arbiter]') && line.includes('REVISE_PLAN') && line.includes('[엔진 강제]')));
  } finally {
    h.cleanup();
  }
});

test('approve 입력 검증: 없는 질문·없는 선택지·빈 답은 상태를 바꾸지 않고 거부한다', async () => {
  const h = harness(queues([fx('arbiter-ask-owner')]));
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    const id = asked.state.pendingQuestion?.id ?? '';
    const seq = asked.state.seq;
    await assert.rejects(() => h.orch.answer('q-00000000', '1', null), UsageError);
    await assert.rejects(() => h.orch.answer(id, '9', null), /선택지 9가 없습니다/);
    await assert.rejects(() => h.orch.answer(id, null, null), /답이 비어 있습니다/);
    assert.equal(h.orch.status().state.seq, seq);
    // 선택 없이 메모만으로도 답할 수 있다(집사가 만든 질문): 메모가 집사에게 간다
    const noted = await h.orch.answer(id, null, '둘 다 싫고, done만 빼줘');
    assert.equal(noted.state.phase, 'ARBITRATE_PRE');
    assert.deepEqual(noted.state.ownerAnswers.map((a) => [a.choiceId, a.note]), [[null, '둘 다 싫고, done만 빼줘']]);
  } finally {
    h.cleanup();
  }
});

test('CLI: run → 코드 3, approve --choose 1 --resume → 코드 0 (mock 시나리오 ask-owner)', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(`ERR ${line}`), env: { PATH: process.env.PATH ?? '', WALTER_MOCK_SCENARIO: 'ask-owner' }, cwd: repo };
    assert.equal(await main(['run', '간단한 할 일 앱 CLI를 만들어줘', '--worker', 'mock'], io), 3);
    const questionId = /walter approve (q-[0-9a-f]{8}) --choose/.exec(out.join('\n'))?.[1] ?? '';
    assert.ok(questionId);
    assert.equal(await main(['approve', questionId, '--choose', '7'], io), 2);
    assert.equal(await main(['approve'], io), 2);
    out.length = 0;
    // 다음 명령은 환경변수 없이 친다: 목표가 자기 시나리오를 기억하고 있어야 한다
    const later = { ...io, env: { PATH: process.env.PATH ?? '' } };
    assert.equal(await main(['approve', questionId, '--choose', '1', '--note', '성능 측정은 빼고', '--resume'], later), 0, out.join('\n'));
    assert.ok(out.some((line) => line.startsWith('[5 arbiter]') && line.includes('PROCEED_WITH_CHANGES')));
    assert.ok(out.some((line) => line.startsWith('[done]')));
    assert.equal(await main(['resume'], io), 0, '끝난 목표를 resume하면 코드 0');
  } finally {
    rm(root);
  }
});
