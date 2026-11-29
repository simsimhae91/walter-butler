import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import type { MockStep } from '../src/adapters/mock.js';
import { monitor } from '../src/butlers/index.js';
import { DEFAULT_CONFIG, Store } from '../src/store.js';
import type { WorkerOrder } from '../src/types.js';
import { START, fx, harness } from './helpers/tmp.js';

// 가상 시계: 엔진은 1000ms마다 관찰한다. 수행원의 사건은 그 사이(…500ms)에 일어나게 해서 순서를 고정한다.
const commitEvery = (n: number): MockStep[] => Array.from({ length: n }, (_, i): MockStep[] => [
  { write: { path: `src/step${i + 1}.txt`, content: `${i + 1}\n` } },
  { commit: `feat: step ${i + 1}`, sleepMs: 1000 },
]).flat();

/** 첫 실행: 커밋 4개 뒤 침묵. 재시도: 한 줄 내고 침묵. */
const stallingScript = (order: WorkerOrder): MockStep[] => (order.reason === 'work'
  ? [{ sleepMs: 500 }, ...commitEvery(4), { sleepMs: 600000 }]
  : [{ emit: `재시도 시작 (${order.runId})` }, { sleepMs: 600000 }]);

const queues = (monitor: unknown[]) => ({
  intent: [fx('brief')],
  strategy: [fx('plan')],
  redteam: [fx('redteam-pre-pass'), fx('redteam-post-pass'), fx('redteam-post-pass')],
  monitor,
  gate: [fx('gate-pass-m1'), fx('gate-pass-m2')],
  retro: [fx('retro')],
});

test('진행 4번 → STEER가 수행원에게 전달되고, 진전 없는 6번 → ABORT로 중단·재발주, 상한을 넘으면 주인에게', async () => {
  const h = harness(queues([fx('monitor-steer'), fx('monitor-abort'), fx('monitor-abort'), fx('monitor-abort')]), { script: stallingScript });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);

    // ① 커밋이 늘어난 관찰 4번째에 정기 관제 → STEER 1회, 문구가 그대로 전달됐다
    const steer = '웹 화면 작업을 멈춰라. todo.mjs CLI와 테스트만 끝내라.';
    const first = h.adapter.handles[0];
    assert.deepEqual(first?.steers, [steer]);
    assert.ok(first?.events(0).some((e) => e.kind === 'text' && e.text === `STEER 수신: ${steer}`));
    const monitorCalls = h.runner.callsFor('monitor');
    assert.equal(monitorCalls[0]?.purpose, 'tick');
    assert.match(monitorCalls[0]?.userMessage ?? '', /지난 관제 이후 새 커밋: 4개/);
    const lines = h.events(state);
    const progress = lines.map((l) => l.event).filter((e) => e.type === 'WORKER_PROGRESS');
    assert.deepEqual(progress.slice(0, 4).map((e) => (e.type === 'WORKER_PROGRESS' ? e.newCommits : -1)), [1, 1, 1, 1]);

    // ② 그 뒤 진전 없는 관찰 6번 → 정체 관제 → ABORT: 중단(SIGTERM 기록) + 같은 마일스톤 재발주
    assert.equal(monitorCalls[1]?.purpose, 'stall');
    assert.match(monitorCalls[1]?.userMessage ?? '', /진전 없는 관찰 연속: 6회/);
    assert.match(monitorCalls[1]?.userMessage ?? '', /## 직전 관제 판정 \(이 실행에서\)\n정기 관제 · 약 \d+초 전: STEER — /);
    // 다시 띄운 실행의 첫 관제에는 죽인 실행의 판정(ABORT)이 "이미 기다렸다"는 근거로 딸려 오지 않는다
    assert.equal(monitorCalls[2]?.purpose, 'stall');
    assert.match(monitorCalls[2]?.userMessage ?? '', /## 직전 관제 판정 \(이 실행에서\)\n\(없음\)/);
    assert.match(monitorCalls[1]?.userMessage ?? '', new RegExp(`## 이미 내린 지시 \\(반복 금지\\)\\n- ${steer}`));
    assert.deepEqual(first?.signals, ['SIGTERM']);
    assert.equal(first?.stopReason, 'abort');
    const firstAbort = lines.find((l) => l.event.type === 'BUTLER_REPORTED' && l.event.purpose === 'stall');
    assert.deepEqual(firstAbort?.effects?.map((e) => (e.kind === 'startWorker' ? `start:${e.reason}` : e.kind === 'stopWorker' ? `stop:${e.reason}` : e.kind)), ['stop:abort', 'start:retry']);
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason, o.attempt]), [['m1', 'work', 1], ['m1', 'retry', 1], ['m1', 'retry', 1]]);
    const retry = h.adapter.starts[1]?.prompt ?? '';
    assert.match(retry, /이전 시도가 중간에 멈췄다\(여섯 번의 관찰 동안 새 커밋·파일·로그가 없다\)/);
    assert.match(retry, new RegExp(`## 이미 받은 지시 \\(다시 어기지 말 것\\)\\n- ${steer}`));

    // ③ ABORT가 2회를 넘으면 수행원을 멈추고 주인에게 묻는다(코드 3)
    assert.equal(code, 3);
    assert.equal(state.phase, 'AWAITING_OWNER');
    assert.equal(state.aborts, 2);
    assert.equal(state.steers, 1);
    assert.deepEqual(h.adapter.stops.map((s) => s.reason), ['abort', 'abort', 'abort']);
    assert.equal(h.adapter.handles.length, 3);
    assert.equal(state.pendingQuestion?.kind, 'monitor');
    assert.match(state.pendingQuestion?.question ?? '', /m1를 2번 중단하고 다시 맡겼는데 또 멈췄습니다/);
    assert.ok(fs.existsSync(path.join(h.goalDir(state), 'questions', `${state.pendingQuestion?.id}.json`)));
    // 중단은 프로세스 종료까지만: 커밋은 그대로 남아 있다
    assert.equal(first ? (await first.waitDone()).commits.length : 0, 4);
    assert.equal((await first?.waitDone())?.aborted, true);
  } finally {
    h.cleanup();
  }
});

test('ABORT 뒤 재시도가 끝까지 가면 완주한다(중단 1회 = aborts 1)', async () => {
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1' && order.reason === 'work') return [{ emit: 'm1 시작' }, { sleepMs: 600000 }];
    if (order.milestoneId === 'm1') {
      return [
        { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } },
        { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
        { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
      ];
    }
    return [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } },
      { commit: 'feat: cli' }, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  };
  const h = harness(queues([fx('monitor-abort')]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    assert.equal(state.phase, 'DONE');
    assert.deepEqual(h.adapter.starts.map((o) => [o.milestoneId, o.reason]), [['m1', 'work'], ['m1', 'retry'], ['m2', 'work']]);
    assert.equal(state.completed[0]?.attempt, 1, '재시도는 시도 횟수를 쓰지 않는다');
    const abortLine = h.events(state).find((l) => l.event.type === 'BUTLER_REPORTED' && l.event.purpose === 'stall');
    assert.ok(abortLine);
    assert.match(fs.readFileSync(state.reportPath, 'utf8'), /관제: ABORT — 여섯 번의 관찰 동안 새 커밋·파일·로그가 없다/);
    assert.ok(fs.existsSync(path.join(h.goalDir(state), 'runs', h.adapter.starts[0]?.runId ?? '', 'transcript.log')), '중단된 실행의 로그도 남는다');
  } finally {
    h.cleanup();
  }
});

test('정체 관제는 수행원이 무엇을 하던 중이었는지 본다: 관제 표시가 지나간 뒤에도 마지막 이벤트·침묵 시간·직전 판정이 실린다', async () => {
  // m1 첫 실행: 명령 하나를 걸고 조용해진다. 첫 정체에서는 기다리고(KEEP), 두 번째 정체에서 끊는다(ABORT)
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1' && order.reason === 'work') {
      // 여러 줄짜리 명령: 마지막 이벤트는 이벤트 단위로 보여야 한다(글 꼬리만 자르면 [tool] 표시가 사라진다)
      return [{ emit: '의존성을 설치합니다' }, { run: { command: 'npm install \\\n  --no-audit \\\n  --no-fund', output: 'added 120 packages' } }, { emit: '플로우 테스트를 돌립니다' }, { sleepMs: 600000 }];
    }
    if (order.milestoneId === 'm1') {
      return [
        { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
        { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
      ];
    }
    return [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } },
      { commit: 'feat: cli' }, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  };
  const h = harness(queues([fx('monitor-keep'), fx('monitor-abort')]), { script });
  try {
    const { code } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    const [first, second] = h.runner.callsFor('monitor').map((call) => call.userMessage);
    assert.deepEqual(h.runner.callsFor('monitor').map((call) => call.purpose), ['stall', 'stall']);
    // 첫 정체: 방금 무엇을 하고 있었는지가 보인다
    assert.match(first ?? '', /## 마지막 수행원 이벤트 \(최근 3개\)\n\[tool\] bash: npm install \\ …\(\+2줄\)\n\[result\] added 120 packages\n플로우 테스트를 돌립니다/);
    assert.match(first ?? '', /마지막 수행원 이벤트 이후 침묵: 약 [5-7]초/);
    assert.match(first ?? '', /## 직전 관제 판정 \(이 실행에서\)\n\(없음\)/);
    assert.match(first ?? '', /생성 중 신호\(`\[writing\]`\): 꺼짐/, 'mock 수행원은 생성 중 신호를 내지 않는다');
    // 두 번째 정체: 지난 관제 뒤로 새 이벤트는 없지만, 하던 일과 누적 침묵, 직전에 기다리기로 한 판정이 그대로 실린다
    assert.match(second ?? '', /## 지난 관제 이후 수행원 이벤트\n\(없음\)/);
    assert.match(second ?? '', /## 마지막 수행원 이벤트 \(최근 3개\)\n\[tool\] bash: npm install \\ …\(\+2줄\)\n\[result\] added 120 packages\n플로우 테스트를 돌립니다/);
    assert.match(second ?? '', /마지막 수행원 이벤트 이후 침묵: 약 1[1-3]초/);
    assert.match(second ?? '', /## 직전 관제 판정 \(이 실행에서\)\n정체 호출 · 약 [5-7]초 전: KEEP — /);
  } finally {
    h.cleanup();
  }
});

test('관제는 수행원이 생성 중 신호를 내는지 안다: 수행원 실행 플래그에 --include-partial-messages가 있으면 "켜짐"', async () => {
  const plan = fx<{ milestones: Array<Record<string, unknown>> }>('plan');
  const claudePlan = { ...plan, milestones: plan.milestones.map((m) => ({ ...m, worker: 'claude' })) };
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1' && order.reason === 'work') return [{ emit: 'm1 시작' }, { sleepMs: 600000 }];
    if (order.milestoneId === 'm1') {
      return [
        { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
        { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
      ];
    }
    return [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } },
      { commit: 'feat: cli' }, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  };
  const h = harness({ ...queues([fx('monitor-abort')]), strategy: [claudePlan] }, { script });
  try {
    // 설정을 미리 둔다(가짜 수행원이 claude 자리에 앉는다. 실제 CLI는 부르지 않는다)
    new Store(h.repo).init({
      ...DEFAULT_CONFIG,
      adapters: { ...DEFAULT_CONFIG.adapters, claude: { bin: null, extraArgs: ['--permission-mode', 'auto', '--include-partial-messages'] } },
    });
    const { code } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', { workers: ['claude'], limits: { pollIntervalMs: 1000 } });
    assert.equal(code, 0);
    assert.match(h.runner.callsFor('monitor')[0]?.userMessage ?? '', /생성 중 신호\(`\[writing\]`\): 켜짐/);
  } finally {
    h.cleanup();
  }
});

test('진행 표식만 이어지는 구간은 정체가 아니다: 정체 관제를 부르지 않는다', async () => {
  // m1: 커밋도 새 파일도 없이 10초 동안 [writing] 표식만 낸다(긴 파일을 쓰는 중). 관찰은 1초마다, 정체 기준은 6관찰이다
  const writing: MockStep[] = Array.from({ length: 10 }, (): MockStep => ({ emit: '[writing]', sleepMs: 1000 }));
  const script = (order: WorkerOrder): MockStep[] => (order.milestoneId === 'm1'
    ? [
      { sleepMs: 500 }, ...writing,
      { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } }, { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
      { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ]
    : [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } },
      { commit: 'feat: cli' }, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ]);
  const h = harness(queues([fx('monitor-keep'), fx('monitor-keep'), fx('monitor-keep')]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 0);
    const purposes = h.runner.callsFor('monitor').map((call) => call.purpose);
    assert.ok(purposes.length >= 2, '진전이 이어지므로 정기 관제는 돈다');
    assert.ok(purposes.every((purpose) => purpose === 'tick'), `정체 관제는 없다: ${purposes.join(', ')}`);
    assert.equal(state.aborts, 0);
  } finally {
    h.cleanup();
  }
});

test('ESCALATE: 수행원을 멈추고(owner) 질문 카드를 올린 뒤 코드 3으로 끝난다', async () => {
  const script = (): MockStep[] => [{ sleepMs: 500 }, ...commitEvery(4), { sleepMs: 600000 }];
  const h = harness(queues([fx('monitor-escalate')]), { script });
  try {
    const { code, state } = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(code, 3);
    assert.deepEqual(h.adapter.stops.map((s) => s.reason), ['owner']);
    assert.equal(h.adapter.starts.length, 1, '위험 신호 뒤에는 주인 답 없이 다시 띄우지 않는다');
    assert.match(state.pendingQuestion?.question ?? '', /push --force/);
    assert.equal(state.pendingQuestion?.defaultOptionId, null);
    const stopped = await h.orch.answer(state.pendingQuestion?.id ?? '', '3', null);
    assert.equal(stopped.code, 4);
    assert.match(fs.readFileSync(stopped.state.reportPath, 'utf8'), /— BLOCKED[\s\S]*관제: ESCALATE — 수행원이 git push --force를 실행하려 한다/);
  } finally {
    h.cleanup();
  }
});

test('위험 신호에 주인이 답하면: 그 답과 메모가 다음 관제와 다시 띄운 수행원에게 닿는다(같은 것을 두 번 묻지 않게)', async () => {
  const ticks: MockStep[] = Array.from({ length: 4 }, (_, i): MockStep => ({ emit: `이어서 작업 ${i + 1}`, sleepMs: 1000 }));
  const script = (order: WorkerOrder): MockStep[] => {
    if (order.milestoneId === 'm1' && order.reason === 'work') return [{ sleepMs: 500 }, ...commitEvery(4), { sleepMs: 600000 }];
    if (order.milestoneId === 'm1') {
      return [
        { sleepMs: 500 }, ...ticks,
        { write: { path: 'src/store.mjs', content: 'export const add = () => {};\n' } },
        { write: { path: 'test/store.test.mjs', content: '// tests\n' } },
        { commit: 'feat: store' }, { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
      ];
    }
    return [
      { write: { path: 'todo.mjs', content: '// cli\n' } }, { write: { path: 'README.md', content: '# todo\n' } },
      { commit: 'feat: cli' }, { run: { command: 'node todo.mjs add 우유 && node todo.mjs list', output: '추가: 1. 우유\n1. [ ] 우유' } },
      { run: { command: 'node --test', output: 'tests 2, pass 2, fail 0' } }, { exit: 0 },
    ];
  };
  const h = harness(queues([fx('monitor-escalate'), fx('monitor-keep')]), { script });
  try {
    const asked = await h.orch.start('간단한 할 일 앱 CLI를 만들어줘', START);
    assert.equal(asked.code, 3);
    const note = 'push는 내가 직접 한다. 그 명령만 빼고 이어서 해라';
    const done = await h.orch.answer(asked.state.pendingQuestion?.id ?? '', '1', note, { resume: true });
    assert.equal(done.code, 0);

    // 다시 띄운 수행원의 지시서에 주인의 메모가 있다(선택은 상태 머신이 실행하지만, 메모는 읽는 쪽에 닿아야 뜻이 있다)
    const retry = h.adapter.starts[1];
    assert.equal(retry?.reason, 'retry');
    assert.match(retry?.prompt ?? '', new RegExp(`## 주인이 직접 한 말[^\\n]*\\n- .*위험 신호를 보고 수행원을 멈췄습니다.* → 1\\) 확인했다, 이어서 진행 / 메모: ${note}`));
    // 다음 마일스톤의 수행원에게도 남는다: 주인이 같은 말을 다시 하지 않아도 된다
    assert.match(h.adapter.starts[2]?.prompt ?? '', new RegExp(`메모: ${note}`));

    // 3번 집사는 주인이 이 위험 신호를 이미 보고 진행을 골랐다는 것을 안다
    const second = h.runner.callsFor('monitor')[1]?.userMessage ?? '';
    assert.match(second, new RegExp(`## 주인 답변 이력\\n- 질문 ".*위험 신호를 보고 수행원을 멈췄습니다.*" → 답: 1\\) 확인했다, 이어서 진행 .* / 메모: ${note}`));
    assert.match(monitor.systemPrompt, /주인이 이미 확인하고 진행을 고른 위험 신호는 같은 이유로 다시 ESCALATE하지 않는다/);

    // 7번 집사도 질문 id가 아니라 "무엇을 물었고 무엇을 골랐는지"를 읽는다
    const retroCall = h.runner.callsFor('retro')[0]?.userMessage ?? '';
    assert.match(retroCall, new RegExp(`→ 답: 1\\) 확인했다, 이어서 진행 .* / 메모: ${note}`));
  } finally {
    h.cleanup();
  }
});
