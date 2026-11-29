import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import type { MockStep } from '../src/adapters/mock.js';
import type { ButlerReport, GateReport, WorkerOrder } from '../src/types.js';
import { START, fx, harness, sh } from './helpers/tmp.js';

const queues = (gate: unknown[], postRuns = 3) => ({
  intent: [fx('brief')],
  strategy: [fx('plan')],
  redteam: [fx('redteam-pre-pass'), ...Array.from({ length: postRuns }, () => fx('redteam-post-pass'))],
  gate,
  retro: [fx('retro')],
});

test('게이트 반려 1회 → 같은 마일스톤 재작업 → 두 번째 게이트 통과 → DONE', async () => {
  const h = harness(queues([fx('gate-pass-m1'), fx('gate-reject-m2'), fx('gate-pass-m2')]));
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.phase, 'DONE');

    // 반려된 마일스톤(m2)에 수행원을 두 번 띄웠다
    const m2 = h.adapter.starts.filter((order) => order.milestoneId === 'm2');
    assert.equal(m2.length, 2);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason, o.attempt]), [['m1', 'work', 1], ['m2', 'work', 1], ['m2', 'rework', 2]]);

    // 두 번째 지시서에 반려 사유가 그대로 들어 있다
    const rework = m2[1]?.prompt ?? '';
    assert.match(rework, /이전 결과가 문지기에게 반려되었다/);
    assert.match(rework, /c1 증거 없음: add 뒤 list 출력이 로그에 없다/);
    assert.match(rework, /`node todo\.mjs add 우유 && node todo\.mjs list`를 실행하고 출력을 최종 보고에 남긴다/);
    assert.ok(!(m2[0]?.prompt ?? '').includes('문지기 반려 사유'));

    assert.equal(state.attempt, 2);
    assert.equal(state.gateRejects, 1);
    assert.equal(state.completed[1]?.attempt, 2);

    // 문지기는 재검수 때 이전 반려 사유를 본다
    assert.match(h.runner.callsFor('gate')[2]?.userMessage ?? '', /## 이전 반려 사유\n- c1 증거 없음/);
    const report = fs.readFileSync(state.reportPath, 'utf8');
    assert.match(report, /반려: m2 — c1 증거 없음/);
    assert.match(report, /m2 CLI 진입점과 사용법 \(mock, 시도 2\) — 게이트 통과/);
    assert.ok(h.out.some((line) => line.startsWith('[6 gate]') && line.includes('REJECT')));
  } finally {
    h.cleanup();
  }
});

test('코드 강제 검증: 문지기가 PASS라고 해도 증거가 "없음"이면 엔진이 REJECT로 내리고 재작업시킨다', async () => {
  const h = harness(queues([fx('gate-pass-m1'), fx('gate-pass-m2-no-evidence'), fx('gate-pass-m2')]));
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.gateRejects, 1, '거짓 통과 1회가 반려로 집계된다');
    assert.equal(h.adapter.starts.length, 3);

    const gates = h.events(state)
      .map((line) => line.event)
      .filter((event): event is Extract<typeof event, { type: 'BUTLER_REPORTED' }> => event.type === 'BUTLER_REPORTED' && event.payload.role === 'gate')
      .map((event) => (event.payload as Extract<ButlerReport, { role: 'gate' }>).report as GateReport);
    assert.deepEqual(gates.map((g) => g.verdict), ['PASS', 'REJECT', 'PASS']);
    assert.deepEqual(gates[1]?.enforced, ['c1: 증거 없음', 'c2: 증거가 walter의 기록(변경 파일·커밋·도구 출력)을 인용하지 않음']);

    const rework = h.adapter.starts[2]?.prompt ?? '';
    assert.match(rework, /문지기의 통과 판정에 walter가 기록한 증거가 없어 엔진이 반려했다/);
    assert.match(rework, /c1 "`node todo\.mjs add 우유` 뒤/);
    assert.ok(h.out.some((line) => line.includes('[엔진 강제]')));
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /반려: m2 — c1: 증거 없음; c2: .* \[엔진 강제\]/);
  } finally {
    h.cleanup();
  }
});

test('코드 강제 검증: 문지기가 수행원이 쓴 글을 인용해 PASS를 내면 엔진이 REJECT로 내린다(말은 증거가 아니다)', async () => {
  // m2 첫 시도: 검증 명령을 실행하지 않고 "통과했다"고만 쓴다. 재작업: 실제로 실행한다
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1') {
      return [
        { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
        { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
      ];
    }
    const files: MockStep[] = [
      { write: { path: 'todo.mjs', content: `// cli ${order.attempt}\n` } }, { write: { path: 'README.md', content: '# todo\n' } }, { commit: `feat: cli ${order.attempt}` },
    ];
    return order.reason === 'work'
      ? [...files, { emit: '검증: node todo.mjs list → 1. [ ] 우유 / node --test → tests 2, pass 2, fail 0. 모두 통과했습니다.' }, { exit: 0 }]
      : [
        ...files, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
        { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { emit: '검증 명령 두 개를 실행했습니다.' }, { exit: 0 },
      ];
  };
  const h = harness(queues([fx('gate-pass-m1'), fx('gate-pass-m2'), fx('gate-pass-m2')]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.gateRejects, 1, '말만 있는 통과 1회가 반려로 집계된다');
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m2', 'work'], ['m2', 'rework']]);
    const gates = h.events(state)
      .map((line) => line.event)
      .filter((event): event is Extract<typeof event, { type: 'BUTLER_REPORTED' }> => event.type === 'BUTLER_REPORTED' && event.payload.role === 'gate')
      .map((event) => (event.payload as Extract<ButlerReport, { role: 'gate' }>).report as GateReport);
    assert.deepEqual(gates.map((g) => g.verdict), ['PASS', 'REJECT', 'PASS']);
    assert.deepEqual(gates[1]?.enforced, [
      'c1: 인용한 문구가 도구 출력에 없고 수행원이 쓴 글에만 있음(수행원의 말은 증거가 아니다)', 'c2: 인용한 문구가 도구 출력에 없고 수행원이 쓴 글에만 있음(수행원의 말은 증거가 아니다)',
    ]);
    assert.match(h.adapter.starts[2]?.prompt ?? '', /확인 명령을 직접 실행하라/);
  } finally {
    h.cleanup();
  }
});

/** m1은 평범하게 끝나고, m2는 첫 실행에서 검증 명령을 다 돌린 뒤 재작업에서 rework 단계만 밟는 스크립트. */
const reworkScript = (rework: MockStep[]) => (order: WorkerOrder): MockStep[] => {
  if (order.milestoneId === 'm1') {
    return [
      { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
      { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  }
  return order.reason === 'work'
    ? [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } }, { commit: 'feat: cli' },
      { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { emit: '검증 명령 두 개를 실행했습니다.' }, { exit: 0 },
    ]
    : rework;
};
/** 첫 검수: c1만 빠졌다(나머지는 출력으로 확인). 두 번째 검수: 첫 실행의 출력을 그대로 인용해 통과시킨다(파일 이름 없이 출력만). */
const firstGate = (): GateReport => {
  const reject = fx<GateReport>('gate-reject-m2');
  return { ...reject, checked: reject.checked.map((c) => (c.criterionId === 'c2' ? { ...c, evidence: '도구 출력 `tests 2, pass 2, fail 0`' } : c)), missing: ['c1: 원래 저장소의 상태를 보여 주는 출력이 없다'], reworkOrder: '- `git status`를 실행해 출력을 남긴다. 파일은 고치지 않는다.' };
};
const secondGate = (): GateReport => {
  const pass = fx<GateReport>('gate-pass-m2');
  const evidence: Record<string, string> = { c1: '도구 출력 `1. [ ] 우유`, `nothing to commit, working tree clean`', c2: '도구 출력 `tests 2, pass 2, fail 0`' };
  return { ...pass, checked: pass.checked.map((c) => ({ ...c, evidence: evidence[c.criterionId] ?? c.evidence })) };
};

test('재작업이 코드를 바꾸지 않았으면, 앞선 실행에서 확인된 기준은 그때의 출력으로 인정된다(같은 것을 다시 증명시키지 않는다)', async () => {
  // 재작업: 문지기가 시킨 확인 하나만 한다. 코드는 건드리지 않고 다른 검증도 다시 돌리지 않는다
  const script = reworkScript([{ run: { command: 'git status', output: 'nothing to commit, working tree clean' } }, { emit: '상태를 확인했습니다.' }, { exit: 0 }]);
  const h = harness(queues([fx('gate-pass-m1'), firstGate(), secondGate()]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0, '두 번째 검수가 엔진에 반려되지 않는다');
    assert.equal(state.gateRejects, 1);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m2', 'work'], ['m2', 'rework']]);
    // 문지기는 무엇이 이미 확인됐고, 이번 실행에서 코드가 바뀌었는지를 안다
    const second = h.runner.callsFor('gate')[2]?.userMessage ?? '';
    assert.match(second, /## 이전 검수에서 충족으로 확인한 기준\n[^#]*- c2: 도구 출력 `tests 2, pass 2, fail 0`/);
    assert.match(second, /이번 실행에서 코드는 바뀌지 않았다\(새 커밋 0개, 바뀐 파일 0개\)/);
    assert.ok(!/- c1: /.test(second.slice(second.indexOf('## 이전 검수에서 충족으로 확인한 기준'), second.indexOf('## 주인 답변 이력'))), '빠졌던 기준은 확인된 것으로 넘기지 않는다');
  } finally {
    h.cleanup();
  }
});

test('재작업이 코드를 바꿨으면, 앞선 실행의 출력은 낡은 것이다: 그 출력만 인용한 통과는 엔진이 반려한다', async () => {
  // 재작업: 코드를 고치고 커밋했지만 검증을 다시 돌리지 않았다
  const script = reworkScript([{ write: { path: 'todo.mjs', content: '// cli v2\n' } }, { commit: 'fix: cli' }, { emit: '고쳤습니다.' }, { exit: 0 }]);
  const stale = secondGate();
  const h = harness(queues([fx('gate-pass-m1'), firstGate(), { ...stale, checked: stale.checked.map((c) => (c.criterionId === 'c1' ? { ...c, evidence: '도구 출력 `1. [ ] 우유`' } : c)) }]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, limits: { pollIntervalMs: 1000, maxGateRejects: 1 } });
    assert.equal(code, 3, '낡은 출력으로는 통과하지 못해 반려 상한에 걸린다');
    assert.deepEqual(state.gate?.enforced, ['c1: 인용한 문구가 도구 출력에 없음', 'c2: 인용한 문구가 도구 출력에 없음']);
    const second = h.runner.callsFor('gate')[2]?.userMessage ?? '';
    assert.match(second, /이번 실행에서 코드가 바뀌었다\(새 커밋 1개, 바뀐 파일 1개\)/);
    // 수행원에게도 미리 알린다
    assert.match(h.adapter.starts[2]?.prompt ?? '', /코드를 고쳤으면 끝내기 전에 완료 조건의 검증 명령을 전부 다시 실행한다/);
  } finally {
    h.cleanup();
  }
});

test('반려 상한을 넘으면 주인에게 묻고(코드 3), "받아들인다"를 고르면 주인 수용으로 닫는다', async () => {
  const h = harness(queues([fx('gate-pass-m1'), fx('gate-reject-m2'), fx('gate-reject-m2')]));
  try {
    const first = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, limits: { pollIntervalMs: 1000, maxGateRejects: 1 } });
    assert.equal(first.code, 3);
    assert.equal(first.state.phase, 'AWAITING_OWNER');
    const question = first.state.pendingQuestion;
    assert.equal(question?.kind, 'gate');
    assert.match(question?.question ?? '', /m2 .* 2번 반려됐습니다\(상한 1회\)/);
    assert.deepEqual(question?.evidence, ['c1 증거 없음: add 뒤 list 출력이 로그에 없다']);

    // approve만 하고(수행원은 아직 안 뜸) 따로 resume해도, "재작업"은 재작업으로 나간다
    const other = harness(queues([fx('gate-pass-m1'), fx('gate-reject-m2'), fx('gate-reject-m2'), fx('gate-pass-m2')], 4));
    try {
      const asked = await other.orch.start('간단한 할 일 앱 CLI를 만들어줘', { ...START, limits: { pollIntervalMs: 1000, maxGateRejects: 1 } });
      await other.orch.answer(asked.state.pendingQuestion?.id ?? '', '1', null);
      const resumed = await other.orch.resume();
      assert.equal(resumed.code, 0);
      const last = other.adapter.starts.at(-1);
      assert.deepEqual([last?.milestoneId, last?.reason, last?.attempt], ['m2', 'rework', 3]);
      assert.match(last?.prompt ?? '', /이전 결과가 문지기에게 반려되었다/);
      assert.ok(!(last?.prompt ?? '').includes('이전 시도가 중간에 멈췄다'));
    } finally {
      other.cleanup();
    }
    const done = await h.orch.answer(question?.id ?? '', '2', '이번엔 이대로', { resume: true });
    assert.equal(done.code, 0);
    assert.equal(done.state.phase, 'DONE');
    assert.equal(done.state.completed[1]?.acceptedByOwner, true);
    const report = fs.readFileSync(done.state.reportPath, 'utf8');
    assert.match(report, /m2 CLI 진입점과 사용법 .* 주인 수용\(게이트 기준 미달 상태로 닫음\)/);
    assert.match(report, /주인 답변: .* → 2\) 지금 결과를 받아들인다 \(메모: 이번엔 이대로\)/);
  } finally {
    h.cleanup();
  }
});

test('문지기는 마일스톤 전체를 본다: 중단된 첫 시도의 커밋도 증거로 인정된다', async () => {
  // m1 첫 시도: store.mjs를 커밋한 뒤 멈춘다 → 관제 ABORT → 재시도는 테스트 파일만 더한다
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1' && order.reason === 'work') {
      return [{ write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { commit: 'feat: store' }, { sleepMs: 600000 }];
    }
    if (order.milestoneId === 'm1') {
      return [{ write: { path: 'test/store.test.mjs', content: '// tests\n' } }, { commit: 'test: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 }];
    }
    return [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } }, { commit: 'feat: cli' },
      { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  };
  const h = harness({ ...queues([fx('gate-pass-m1'), fx('gate-pass-m2')], 2), monitor: [fx('monitor-abort')] }, { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.gateRejects, 0, 'm1.d1의 증거(src/store.mjs)는 첫 시도의 커밋이다');
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m1', 'retry'], ['m2', 'work']]);
    const gateCall = h.runner.callsFor('gate')[0]?.userMessage ?? '';
    assert.match(gateCall, /커밋 \(2개\)/);
    assert.match(gateCall, /- src\/store\.mjs\n- test\/store\.test\.mjs/);
    assert.equal(sh(h.repo, 'git', ['rev-list', '--count', `main..${state.branch}`]), '3');
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /브랜치 `walter\/g-[^`]+` · 커밋 3개/);
  } finally {
    h.cleanup();
  }
});

test('재계획 뒤의 중단 보고서: "남은 것"은 지금 계획의 남은 마일스톤이다', async () => {
  // m1 통과 → m2에서 레드팀 WARN → 중재 REVISE_PLAN → 새 계획(2개) → 착수 전 레드팀 BLOCK → 중재 STOP
  const h = harness({
    intent: [fx('brief')],
    strategy: [fx('plan'), fx('plan-revised')],
    redteam: [fx('redteam-pre-pass'), fx('redteam-post-pass'), fx('redteam-post-warn'), fx('redteam-pre-block')],
    arbiter: [fx('arbiter-revise-plan'), fx('arbiter-stop')],
    gate: [fx('gate-pass-m1')],
  });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 4);
    assert.equal(state.completed.length, 1);
    assert.equal(state.milestoneIndex, 0, '새 계획의 첫 마일스톤에서 멈췄다');
    const report = fs.readFileSync(state.reportPath, 'utf8');
    const remaining = report.slice(report.indexOf('## 남은 것'), report.indexOf('## 주인이 정할 것'));
    assert.match(remaining, /- m1 저장소 계층과 테스트 \(미완\)\n- m2 CLI 진입점과 사용법 \(미완\)/);
    assert.match(report, /- m1 저장소 계층과 테스트 \(mock, 시도 1\) — 게이트 통과/);
  } finally {
    h.cleanup();
  }
});

test('권한에 막힌 수행원: 코드 3으로 묻고, "막힌 채로 검증에 넘긴다"를 고르면 레드팀·문지기로 이어진다', async () => {
  const script = (order: WorkerOrder): MockStep[] => (order.milestoneId === 'm1'
    ? [
      { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
      { deny: 'Bash: node --test' }, { deny: 'Bash: git commit -m "feat: store"' },
      { emit: '검증과 커밋은 하지 못했습니다. (참고: tests 2, pass 2, fail 0 은 실행하지 못함)' }, { exit: 0 },
    ]
    : [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } }, { commit: 'feat: cli' },
      { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ]);
  // 주인이 "막힌 채로 검증에 넘긴다"를 골랐다. 문지기는 실행하지 못한 테스트의 숫자를 수행원의 글에서 인용하면 안 된다:
  // 그렇게 쓴 통과(gate-pass-m1 그대로)는 엔진이 반려하고, 파일이 만들어진 것만 근거로 든 판정은 받는다
  const m1 = fx<GateReport>('gate-pass-m1');
  const honest = { ...m1, checked: m1.checked.map((c) => (c.criterionId === 'm1.d2' ? { ...c, evidence: 'test/store.test.mjs 추가(실행은 권한에 막혔고 주인이 그대로 넘기기로 했다)' } : c)) };
  const h = harness(queues([m1, honest, fx('gate-pass-m2')], 3), { script });
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(asked.code, 3);
    assert.equal(asked.state.pendingQuestion?.kind, 'permission');
    assert.equal(h.runner.callsFor('redteam').length, 1, '착수 전 검증 한 번뿐: 권한 문제로 레드팀·중재를 돌리지 않았다');
    assert.match(h.out.join('\n'), /근거: Bash: node --test \/ Bash: git commit -m "feat: store"/);
    const again = await h.orch.answer(asked.state.pendingQuestion?.id ?? '', '2', null, { resume: true });
    // 첫 문지기 판정은 수행원의 글 "(참고: tests 2, pass 2, fail 0 …)"을 인용했다 → 엔진 반려 → 재작업 → 또 권한에 막힘
    assert.equal(again.code, 3);
    assert.equal(again.state.gateRejects, 1);
    assert.equal(again.state.gate?.enforced?.[0], 'm1.d2: 인용한 문구가 도구 출력에 없고 수행원이 쓴 글에만 있음(수행원의 말은 증거가 아니다)');
    const done = await h.orch.answer(again.state.pendingQuestion?.id ?? '', '2', null, { resume: true });
    assert.equal(done.code, 0);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m1', 'rework'], ['m2', 'work']]);
  } finally {
    h.cleanup();
  }
});
