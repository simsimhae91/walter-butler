import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTLERS, SEATS, citesWorkerResult, consult, enforceGate, gate, intent, strategy } from '../src/butlers/index.js';
import type { EvidenceFacts } from '../src/butlers/index.js';
import { SchemaError } from '../src/butlers/contract.js';
import { MockButlerRunner } from '../src/runners/mock.js';
import { ButlerOutputError } from '../src/runners/types.js';
import type { GateReport, GoalState, TaskBrief } from '../src/types.js';
import { errorSignature, inlineFile, maskSecrets, tailClip } from '../src/util/inline.js';
import { extractJsonObject } from '../src/util/json.js';
import { created, ctxFor, feed, finished, fx, reported, runningState } from './helpers/tmp.js';

const intake = (): GoalState => feed([created()]).state;

/** m2(마지막 마일스톤) 게이트 직전 상태와, 그 실행의 사실. */
function atLastGate(): GoalState {
  const m1 = runningState();
  const m2 = feed([finished(m1), reported('redteam', 'post', fx('redteam-post-pass'), 21), reported('gate', 'milestone', fx('gate-pass-m1'), 22)], m1).state;
  return feed([finished(m2, 30), reported('redteam', 'post', fx('redteam-post-pass'), 31)], m2).state;
}

const FACTS: EvidenceFacts = {
  runId: 'r0008-m2-work', exitCode: 0, aborted: false, durationMs: 1000,
  commits: ['abc1234def5678900000'], filesTouched: ['todo.mjs', 'README.md', 'NOTES.md'],
  finalMessage: '무엇을 했나: CLI를 만들었습니다. 모든 검증을 마쳤고 문제 없습니다.',
  logText: 'm2 시작\n[tool] bash: node todo.mjs add 우유 && node todo.mjs list\n[result] 추가: 1. 우유\n1. [ ] 우유\n[tool] bash: node --test\n[result] tests 2, pass 2, fail 0\n무엇을 했나: CLI를 만들었습니다. 모든 검증을 마쳤고 문제 없습니다.\n',
  toolOutput: '[result] 추가: 1. 우유\n1. [ ] 우유\n[result] tests 2, pass 2, fail 0\n',
  logTail: '', checks: '', diffStat: '', runChange: { commits: 1, files: 3, known: true }, carriedRuns: 0,
};

test('정상 JSON은 7개 역할 모두 계약을 통과한다', () => {
  const m1 = runningState();
  const gateState = feed([finished(m1), reported('redteam', 'post', fx('redteam-post-pass'), 21)], m1).state;
  const brief = BUTLERS.intent.validate(fx('brief'), ctxFor(intake(), 'brief'));
  assert.equal(brief.doneCriteria.length, 2);
  assert.equal(brief.repoPath, '/tmp/repo', '경로는 집사 출력이 아니라 엔진 값으로 채운다');
  assert.equal(BUTLERS.strategy.validate(fx('plan'), ctxFor(intake(), 'plan')).milestones.length, 2);
  assert.equal(BUTLERS.monitor.validate(fx('monitor-keep'), ctxFor(m1, 'tick')).action, 'KEEP');
  assert.equal(BUTLERS.redteam.validate(fx('redteam-pre-warn'), ctxFor(intake(), 'pre')).findings[0]?.id, 'f1');
  assert.equal(BUTLERS.arbiter.validate(fx('arbiter-proceed-with-changes'), ctxFor(m1, 'pre')).changes.length, 2);
  assert.equal(BUTLERS.gate.validate(fx('gate-pass-m1'), ctxFor(gateState, 'milestone')).verdict, 'PASS');
  assert.equal(BUTLERS.retro.validate(fx('retro-feedback'), ctxFor(m1, 'feedback')).profileAdditions[0]?.section, 'forbidden');
  assert.deepEqual(SEATS.map((id) => BUTLERS[id].seat), [1, 2, 3, 4, 5, 6, 7]);
});

test('코드 펜스·설명이 섞인 출력에서도 본문 JSON을 꺼낸다', async () => {
  const noisy = `알겠습니다. 브리프입니다.\n\`\`\`json\n${JSON.stringify(fx('brief'), null, 2)}\n\`\`\`\n이상입니다.`;
  const runner = new MockButlerRunner({ intent: [noisy] });
  const result = await consult(runner, intent, ctxFor(intake(), 'brief'));
  assert.equal(result.repaired, false);
  assert.equal(result.report.goal, fx<TaskBrief>('brief').goal);
  assert.equal(extractJsonObject('JSON이 없는 글'), undefined);
  assert.equal(extractJsonObject('[1, 2, 3]'), undefined);
});

test('필드 누락·타입 오류 → 복구 요청 1회 뒤 성공', async () => {
  const broken = { ...fx('brief'), doneCriteria: 'c1, c2' };
  const runner = new MockButlerRunner({ intent: [broken, fx('brief')] });
  const result = await consult(runner, intent, ctxFor(intake(), 'brief'));
  assert.equal(result.repaired, true);
  assert.equal(runner.calls.length, 2);
  assert.match(runner.calls[1]?.userMessage ?? '', /TaskBrief 스키마 검증에 실패/);
  assert.match(runner.calls[1]?.userMessage ?? '', /doneCriteria/);
  assert.match(runner.calls[1]?.userMessage ?? '', /JSON만 다시 출력하라\. 설명 금지/);
});

test('두 번 다 깨지면 ButlerOutputError — 기본값으로 대체하지 않는다', async () => {
  const runner = new MockButlerRunner({ gate: [{ verdict: 'MAYBE' }, '죄송합니다, JSON을 만들 수 없습니다'] });
  await assert.rejects(
    () => consult(runner, gate, ctxFor(atLastGate(), 'milestone')),
    (err: unknown) => err instanceof ButlerOutputError && err.role === 'gate' && /1차/.test(err.message) && /복구 후/.test(err.message),
  );
  assert.equal(runner.calls.length, 2, '복구는 한 번만 요청한다');
});

test('mock 집사 큐가 비면 예외(마지막 값을 반복하지 않는다)', async () => {
  const runner = new MockButlerRunner({ intent: [fx('brief')] });
  await consult(runner, intent, ctxFor(intake(), 'brief'));
  await assert.rejects(() => consult(runner, intent, ctxFor(intake(), 'brief')), /큐가 비었습니다/);
});

test('시스템 프롬프트에 §13의 필수 문장이 들어 있다', () => {
  const required: Record<string, string[]> = {
    intent: ['요청에 있는 것만 브리프에 쓴다. 없는 기능은 질문으로 올린다.', '완료 기준은 명령이나 관찰로 확인 가능해야 한다.', '가정은 assumptions에 전부 적는다.', '질문은 최대 3개, 틀린 추측이 마일스톤 하나를 버리게 하거나 주인의 취향·돈·외부 노출에 닿을 때만.', '프로파일에 답이 있는 것은 묻지 않는다.'],
    strategy: ['수행원 선택 이유를 한 줄로 쓴다', '마일스톤은 1~5개, 각각 30분~2시간 분량.', '한 번에 끝낼 수 있는 일은 쪼개지 않고 1개로 둔다', '지시서는 그대로 실행 가능하게: 파일, 검증 명령, 멈출 조건.', 'nonGoals를 지시서에 옮겨 적는다.', '설치되지 않은 수행원은 고르지 않는다.'],
    monitor: ['한 번에 하나만 고른다.', '위험을 봤으면 ESCALATE.', '같은 오류 3회면 다른 방법을 지정한다', '진전이 stallPolls 동안 없으면 ABORT.', 'steerMessage는 수행원에게 그대로 전달되는 명령문.', '이미 한 지시를 반복하지 않는다.'],
    redteam: ['근거 없는 지적은 쓰지 않는다.', 'BLOCK은 되돌릴 수 없는 손실이거나 완료 조건을 만족할 수 없을 때만.', '주장과 증거를 대조한다.', '스타일 취향은 프로파일의 금지 규칙 위반일 때만'],
    arbiter: ['walter는 수행원의 권한·설정·환경을 스스로 바꾸지 않는다', '완료 조건 위반이 최우선.', '증거 있는 쪽이 이긴다.', '주인의 가치 판단이 걸린 것만 ASK_OWNER.', '기술적으로 결론 낼 수 있는 것을 묻지 않는다.', '같은 충돌 두 번이면 ASK_OWNER.', '상한을 늘려서 해결하지 않는다.'],
    gate: ['증거가 없으면 met:false.', '테스트를 약화했거나 nonGoals를 건드렸으면 REJECT.', '재작업 지시는 파일 이름과 할 일을 지정, 최대 5항목.', 'ownerSummary는 12줄 이내, 감탄 금지.'],
    retro: ['근거가 있을 때만 쓴다(주인 발언 또는 같은 실패 2회).', '한 항목 한 줄, 명령문.', '중복 금지.', '주인이 쓴 줄은 고치지 않는다.'],
  };
  for (const id of SEATS) {
    const prompt = BUTLERS[id].systemPrompt;
    for (const sentence of required[id] ?? []) assert.ok(prompt.includes(sentence), `${id} 프롬프트에 없음: ${sentence}`);
    assert.ok(prompt.includes('주어진 입력만으로 판단하고, 파일을 읽거나 쓰지 않는다'), `${id}: 읽고 판단만`);
    assert.ok(prompt.trimEnd().endsWith('JSON만 출력한다.'), `${id}: 마지막은 JSON만`);
    assert.ok(prompt.startsWith(`너는 월터 집사단의 ${BUTLERS[id].seat}번 집사`), `${id}: 맨 앞은 역할 한 줄`);
  }
});

test('전략 계약: 설치 안 된 수행원, 마일스톤 0개·6개, 겹치는 id를 거부하고, 1개짜리 계획은 받는다', () => {
  const ctx = ctxFor(intake(), 'plan');
  const plan = fx<{ milestones: Array<Record<string, unknown>> }>('plan');
  const [m1, m2] = plan.milestones as [Record<string, unknown>, Record<string, unknown>];
  assert.throws(() => strategy.validate({ ...plan, milestones: [{ ...m1, worker: 'codex' }, m2] }, ctx), /설치되지 않았거나/);
  // 한 번에 끝낼 수 있는 일은 마일스톤 1개로 둘 수 있다(억지로 둘로 쪼개면 수행원과 검수가 한 번씩 더 돈다)
  assert.equal(strategy.validate({ ...plan, milestones: [m1] }, ctx).milestones.length, 1);
  assert.throws(() => strategy.validate({ ...plan, milestones: [] }, ctx), SchemaError);
  assert.throws(() => strategy.validate({ ...plan, milestones: [1, 2, 3, 4, 5, 6].map((n) => ({ ...m1, id: `m${n}` })) }, ctx), SchemaError);
  assert.throws(() => strategy.validate({ ...plan, milestones: [m1, { ...m2, id: 'm1' }] }, ctx), /겹침/);
  assert.throws(() => strategy.validate({ ...plan, milestones: [{ ...m1, doneWhen: ['하나뿐'] }, m2] }, ctx), SchemaError);
  // 후보 목록(mock, codex)에 없는 수행원을 "제외"로 적어도 계획에는 남기지 않는다
  const rejected = strategy.validate({ ...plan, rejectedWorkers: [{ worker: 'codex', reason: '미설치' }, { worker: 'sz', reason: '후보에 없음' }] }, ctx).rejectedWorkers;
  assert.deepEqual(rejected, [{ worker: 'codex', reason: '미설치' }]);
});

test('의도 계약: 완료 기준 6개, 선택지 1개짜리 질문, 질문 4개를 거부한다', () => {
  const ctx = ctxFor(intake(), 'brief');
  const brief = fx<TaskBrief>('brief');
  const many = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `c${n}`, statement: '문장', howToCheck: '명령' }));
  assert.throws(() => intent.validate({ ...brief, doneCriteria: many }, ctx), SchemaError);
  const question = fx<TaskBrief>('brief-question').openQuestions[0] as unknown as Record<string, unknown>;
  assert.throws(() => intent.validate({ ...brief, openQuestions: [{ ...question, options: [{ label: '하나', consequence: '뿐' }] }] }, ctx), SchemaError);
  assert.throws(() => intent.validate({ ...brief, openQuestions: [question, question, question, question] }, ctx), SchemaError);
  assert.throws(() => intent.validate({ ...brief, goal: '   ' }, ctx), /비어 있음/);
  const asked = intent.validate(fx('brief-question'), ctx);
  assert.deepEqual(asked.openQuestions[0]?.options.map((o) => o.id), ['1', '2']);
  assert.equal(asked.openQuestions[0]?.kind, 'brief');
});

test('게이트 검증기: 인용이 실제 수행원 결과와 맞을 때만 PASS가 선다', () => {
  const state = atLastGate();
  const ctx = ctxFor(state, 'milestone', { facts: FACTS });
  const pass = gate.validate(fx('gate-pass-m2'), ctx);
  assert.equal(enforceGate(pass, ctx).verdict, 'PASS');
  assert.equal(citesWorkerResult('변경 파일 todo.mjs에 분기', FACTS), true);
  assert.equal(citesWorkerResult('커밋 abc1234에서 추가', FACTS), true);
  assert.equal(citesWorkerResult('실행 로그 `tests 2, pass 2, fail 0`', FACTS), true);
  assert.equal(citesWorkerResult('잘 동작하는 것으로 보인다', FACTS), false);
  assert.equal(citesWorkerResult('로그에 `tests 99, pass 99`가 있다', FACTS), false);
});

test('게이트 검증기: 수행원이 쓴 글에만 있는 인용은 증거가 아니다(바뀐 파일 이름을 곁들여도)', () => {
  const state = atLastGate();
  const ctx = ctxFor(state, 'milestone', { facts: FACTS });
  assert.equal(citesWorkerResult('도구 출력 `1. [ ] 우유`', FACTS), true);
  // 수행원의 완료 보고와 로그의 설명 글에만 있는 문구
  assert.equal(citesWorkerResult('수행원 보고: `모든 검증을 마쳤고 문제 없습니다`', FACTS), false);
  assert.equal(citesWorkerResult('수행원 보고 「모든 검증을 마쳤고 문제 없습니다」', FACTS), false);
  assert.equal(citesWorkerResult('수행원 보고 『모든 검증을 마쳤고 문제 없습니다』', FACTS), false);
  assert.equal(citesWorkerResult('todo.mjs 구현됨. 수행원 보고 `모든 검증을 마쳤고 문제 없습니다`', FACTS), false, '파일이 바뀐 것과 그 주장이 맞는 것은 다르다');
  // 수행원이 쓴 문장에 파일 이름이 들어 있다고 그 문장이 기록이 되지는 않는다
  const boasting: EvidenceFacts = { ...FACTS, finalMessage: 'todo.mjs 테스트 전부 통과했습니다' };
  assert.equal(citesWorkerResult('수행원: "todo.mjs 테스트 전부 통과했습니다"', boasting), false);
  // 아무것도 인용하지 않은 것, 실행 id만 적은 것, 명령 이름만 든 것, walter의 표시만 옮긴 것
  assert.equal(citesWorkerResult('r0008-m2-work 실행에서 확인됨', FACTS), false);
  assert.equal(citesWorkerResult('`node --test`를 실행함', FACTS), false, '명령을 실행했다는 것은 그 결과가 어땠는지를 말해 주지 않는다');
  assert.equal(citesWorkerResult('`[result]` 줄에 통과 표시가 있다', FACTS), false);
  assert.equal(citesWorkerResult('`tests 99, pass 99, fail 0`이 찍혔다', FACTS), false, '어디에도 없는 인용');

  const pass = fx<GateReport>('gate-pass-m2');
  const withC2 = (evidence: string) => enforceGate(gate.validate({ ...pass, checked: pass.checked.map((c) => (c.criterionId === 'c2' ? { ...c, evidence } : c)) }, ctx), ctx);
  const claimed = withC2('todo.mjs: 수행원 보고 "모든 검증을 마쳤고 문제 없습니다"');
  assert.equal(claimed.verdict, 'REJECT');
  assert.deepEqual(claimed.enforced, ['c2: 인용한 문구가 도구 출력에 없고 수행원이 쓴 글에만 있음(수행원의 말은 증거가 아니다)']);
  assert.match(claimed.reworkOrder ?? '', /확인 명령을 직접 실행하라/);
  assert.match(claimed.reworkOrder ?? '', /보고에 적은 글은 세지 않는다/);
  assert.deepEqual(withC2('`tests 99, pass 99, fail 0`').enforced, ['c2: 인용한 문구가 도구 출력에 없음']);
});

test('게이트 검증기: 정직한 증거를 막지 않는다(파일·커밋 표기, walter가 보여 준 diff 요약, 짧은 출력, 줄바꿈·마침표 차이)', () => {
  const facts: EvidenceFacts = {
    ...FACTS,
    filesTouched: ['todo.mjs', 'README.md', 'src/orchestrator/effects.ts'],
    toolOutput: `${FACTS.toolOutput}[result] OK\n[result] ℹ tests 2\nℹ pass 2\nℹ fail 0\n`,
    diffStat: ' todo.mjs | 20 ++++\n README.md | 23 +++\n 2 files changed, 43 insertions(+)',
  };
  // 바뀐 파일을 들면서 식별자·기준 문구를 따옴표에 넣는 것은 흔한 쓰기다: 그 따옴표가 증거를 떨어뜨리지 않는다
  assert.equal(citesWorkerResult('src/orchestrator/effects.ts에 `headline()` 추가', facts), true);
  assert.equal(citesWorkerResult('README.md has a "Usage" section', facts), true);
  assert.equal(citesWorkerResult('기준 "add 뒤 list에 표시"를 todo.mjs가 충족', facts), true);
  assert.equal(citesWorkerResult('todo.mjs에 `add`, `rm` 분기 추가 — 출력 `ok`', facts), true, '짧은 따옴표끼리 짝이 어긋나지 않는다');
  // walter가 문지기에게 보여 준 diff 요약도 walter의 기록이다
  assert.equal(citesWorkerResult('`2 files changed, 43 insertions(+)`', facts), true);
  // 따옴표 안의 파일·커밋 표기
  for (const cited of ['`todo.mjs`', '`todo.mjs:12`', '`todo.mjs:12-40`', '`todo.mjs#L12-L20`', '`orchestrator/effects.ts`', '`/repo/.walter/worktrees/g/src/orchestrator/effects.ts`', '`abc1234`', '`abc1234 feat: todo cli`']) {
    assert.equal(citesWorkerResult(`${cited}에서 확인`, facts), true, cited);
  }
  // 한 줄이 통째로 짧은 출력(`OK`)도 인용할 수 있다. 표시를 붙여 옮겨도 된다
  assert.equal(citesWorkerResult('출력 `OK`', facts), true);
  assert.equal(citesWorkerResult('`[result] OK`', facts), true);
  assert.equal(citesWorkerResult('`[result] ℹ pass 2`', facts), true);
  assert.equal(citesWorkerResult('출력 `KO`', facts), false);
  // 출력 두 줄을 한 줄로 이어 쓰거나 끝에 마침표를 붙여도 같은 인용이다
  assert.equal(citesWorkerResult('`ℹ tests 2 ℹ pass 2 ℹ fail 0`', facts), true);
  assert.equal(citesWorkerResult('출력은 `tests 2, pass 2, fail 0.`', facts), true);
  // 영어 문장의 어포스트로피가 백틱 인용을 삼키지 않고, 한국어 조사가 붙은 작은따옴표도 읽는다
  assert.equal(citesWorkerResult("the worker's output `tests 2, pass 2, fail 0` isn't faked", facts), true);
  assert.equal(citesWorkerResult("list 출력에 '1. [ ] 우유'가 있다", facts), true);
});

test('문지기 프롬프트: 코드가 바뀌었는지 잴 수 없는 폴더에서는 "바뀌지 않았다"고 말하지 않는다', () => {
  const state = { ...atLastGate(), gate: fx<GateReport>('gate-reject-m2') };
  const message = (runChange: EvidenceFacts['runChange']) => gate.buildUserMessage(ctxFor(state, 'milestone', { facts: { ...FACTS, runChange } }));
  assert.match(message({ commits: 0, files: 0, known: true }), /이번 실행에서 코드는 바뀌지 않았다\(새 커밋 0개, 바뀐 파일 0개\): 위 기준의 증거는 그대로 유효하다/);
  assert.match(message({ commits: 1, files: 2, known: true }), /이번 실행에서 코드가 바뀌었다\(새 커밋 1개, 바뀐 파일 2개\)/);
  // git 저장소가 아니면 walter는 변화를 재지 못하고, 검증기도 앞선 실행의 출력을 싣지 않는다
  const unknown = message({ commits: 0, files: 0, known: false });
  assert.ok(!unknown.includes('코드는 바뀌지 않았다'));
  assert.match(unknown, /이번 실행에서 코드가 바뀌었는지 walter가 잴 수 없다\(git 저장소가 아니다\): 위 기준도 이번 실행의 출력으로 다시 확인한다/);
});

test('게이트 검증기: 증거가 비었거나 "없음"이거나 인용이 없으면 PASS를 강제 REJECT로 내린다', () => {
  const state = atLastGate();
  const ctx = ctxFor(state, 'milestone', { facts: FACTS });
  const forced = enforceGate(gate.validate(fx('gate-pass-m2-no-evidence'), ctx), ctx);
  assert.equal(forced.verdict, 'REJECT');
  assert.deepEqual(forced.enforced, ['c1: 증거 없음', 'c2: 증거가 walter의 기록(변경 파일·커밋·도구 출력)을 인용하지 않음']);
  assert.match(forced.reworkOrder ?? '', /c1/);
  assert.equal(forced.ownerSummary, '');

  const pass = fx<GateReport>('gate-pass-m2');
  const dropped = enforceGate(gate.validate({ ...pass, checked: pass.checked.filter((c) => c.criterionId !== 'c2') }, ctx), ctx);
  assert.deepEqual(dropped.enforced, ['c2: 판정이 없음']);
  const unmet = enforceGate(gate.validate({ ...pass, checked: pass.checked.map((c) => (c.criterionId === 'c1' ? { ...c, met: false } : c)) }, ctx), ctx);
  assert.deepEqual(unmet.enforced, ['c1: met=false인데 PASS']);
  const noFacts = ctxFor(state, 'milestone');
  assert.equal(enforceGate(gate.validate(pass, noFacts), noFacts).verdict, 'REJECT');
  const reject = gate.validate(fx('gate-reject-m2'), ctx);
  assert.deepEqual(enforceGate(reject, ctx), reject, 'REJECT는 건드리지 않는다');
});

test('게이트 계약: 다른 마일스톤 id, 재작업 지시 없는 REJECT, 13줄 요약을 거부한다', () => {
  const ctx = ctxFor(atLastGate(), 'milestone', { facts: FACTS });
  assert.throws(() => gate.validate(fx('gate-pass-m1'), ctx), /지금 검수 대상은 m2/);
  assert.throws(() => gate.validate({ ...fx('gate-reject-m2'), reworkOrder: null }, ctx), SchemaError);
  assert.throws(() => gate.validate({ ...fx('gate-pass-m2'), ownerSummary: Array(13).fill('줄').join('\n') }, ctx), /12줄/);
});

test('맥락 인라인: 자르면 생략 표시를 남기고, 비밀값은 가리고, .env는 넣지 않는다', () => {
  const long = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join('\n');
  const clipped = tailClip(long);
  assert.ok(clipped.startsWith('[앞 250줄 생략]'));
  assert.ok(clipped.endsWith('line 450'));
  assert.equal(tailClip('짧은 글'), '짧은 글');
  assert.equal(maskSecrets('API_KEY=abcd1234efgh5678'), 'API_KEY=***');
  assert.equal(maskSecrets('token: ghp_abcdefghijklmnopqrstuvwxyz0123'), 'token: ***');
  assert.ok(!maskSecrets('Authorization: Bearer abcdefghijklmnop123456').includes('abcdefghijklmnop'));
  assert.match(inlineFile('.env', 'SECRET=1'), /\[비밀값 포함으로 제외\]/);
  assert.match(inlineFile('config/.env.local', 'SECRET=1'), /\[비밀값 포함으로 제외\]/);
  const big = inlineFile('notes.md', 'a'.repeat(5000) + 'b'.repeat(5000));
  assert.ok(big.includes('[중략]') && big.length < 7000);
  assert.equal(errorSignature('Error: ENOENT /tmp/a/b.ts:12'), errorSignature('Error: ENOENT /var/x/y.ts:99'));
  assert.notEqual(errorSignature('TypeError: x is not a function'), errorSignature('SyntaxError: unexpected token'));
});
