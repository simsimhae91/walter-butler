import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { ClaudeAdapter, detectConfig, resolveAdapter } from '../src/adapters/index.js';
import { parseClaudeLine } from '../src/adapters/claude.js';
import { clipEnds } from '../src/adapters/cliworker.js';
import type { CliWorkerHandle } from '../src/adapters/cliworker.js';
import { consult, intent } from '../src/butlers/index.js';
import { main } from '../src/cli.js';
import { CliButlerRunner, unwrapClaudeJson } from '../src/runners/cli.js';
import { ButlerTransportError } from '../src/runners/types.js';
import { DEFAULT_CONFIG } from '../src/store.js';
import { isAlive } from '../src/util/proc.js';
import { RealClock } from '../src/util/time.js';
import { argvLog, created, ctxFor, fakeBin, feed, fixturesRoot, gitRepo, orderFor, rm, sh, tmpDir, until } from './helpers/tmp.js';

function setup(childEnv: Record<string, string> = {}, extraArgs: string[] = [], graceMs = 3000) {
  const root = tmpDir();
  const repo = gitRepo(root);
  const runDir = path.join(root, 'runs', 'r0001-m1-work');
  const log = path.join(root, 'argv.log');
  const adapter = new ClaudeAdapter({
    config: { bin: fakeBin('fake-claude.mjs'), extraArgs },
    env: { PATH: process.env.PATH ?? '' },
    childEnv: { WALTER_ARGV_LOG: log, ...childEnv },
    progressMs: 40, graceMs, // 부하가 커도 SIGTERM만으로 끝날 시간을 준다
  });
  return { root, repo, runDir, log, adapter };
}

test('claude 어댑터: probe는 버전을 읽고, 실행 파일이 없으면 available=false(ENOENT)', async () => {
  const s = setup();
  try {
    assert.deepEqual(await s.adapter.probe(), { available: true, version: '9.9.9 (fake-claude)', detail: fakeBin('fake-claude.mjs') });
    const missing = await new ClaudeAdapter({ config: { bin: path.join(s.root, 'no-such-claude') }, env: { PATH: '' } }).probe();
    assert.equal(missing.available, false);
    assert.match(missing.detail, /ENOENT/);
    // WALTER_CLAUDE_BIN이 config.bin보다 앞선다
    const byEnv = resolveAdapter('claude', { config: DEFAULT_CONFIG, env: { PATH: process.env.PATH ?? '', WALTER_CLAUDE_BIN: fakeBin('fake-claude.mjs') }, clock: new RealClock(), repoPath: s.repo });
    assert.equal((await byEnv.probe()).version, '9.9.9 (fake-claude)');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: stream-json을 이벤트로 옮기고 세션·최종 보고·커밋·변경 파일을 모은다', async () => {
  const s = setup({ FAKE_COMMIT: '1' }, ['--permission-mode', 'acceptEdits']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    const result = await handle.waitDone();
    const events = handle.events(0);
    const order = events.filter((e) => e.kind !== 'progress').map((e) => e.kind);
    assert.deepEqual(order, ['init', 'text', 'tool', 'text', 'text', 'text', 'exit']);
    const init = events.find((e) => e.kind === 'init');
    assert.equal(init?.kind === 'init' && init.sessionId, 'sess-fake-001');
    assert.equal(handle.sessionId, 'sess-fake-001');
    assert.deepEqual(events.find((e) => e.kind === 'tool' && e.name === 'Write'), { kind: 'tool', at: events.find((e) => e.kind === 'tool')?.at, name: 'Write', summary: 'a.txt' });
    assert.ok(events.some((e) => e.kind === 'text' && e.text === '[result] tests 2, pass 2, fail 0'));
    assert.ok(events.some((e) => e.kind === 'text' && e.text.includes('"mystery"')), '모르는 줄은 버리지 않고 text로 남긴다');

    assert.equal(result.exitCode, 0);
    assert.equal(result.aborted, false);
    assert.equal(result.finalMessage, '완료: 파일 2개를 만들었습니다');
    assert.equal(result.commits.length, 1);
    assert.equal(result.commits[0], sh(s.repo, 'git', ['rev-parse', 'HEAD']));
    assert.deepEqual(result.filesTouched, ['a.txt', 'b.txt']);
    const last = events.filter((e) => e.kind === 'progress').at(-1);
    assert.deepEqual([last?.kind === 'progress' && last.commits, last?.kind === 'progress' && last.filesTouched], [1, 2]);

    // 로그와 결과는 runs/<runId>/에 남는다
    assert.ok(fs.readFileSync(path.join(s.runDir, 'stdout.jsonl'), 'utf8').includes('"session_id":"sess-fake-001"'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.runDir, 'result.json'), 'utf8')).finalMessage, result.finalMessage);
    assert.ok(!fs.existsSync(path.join(s.runDir, 'worker.pid')));
    assert.deepEqual(argvLog(s.log)[0], ['-p', 'a.txt와 b.txt를 만들어라', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: steer는 프로세스를 끝내고 --resume <sessionId> + 지시문으로 다시 띄운다', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null && handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    const firstPid = handle.pid as number;
    await handle.steer('A 대신 B');
    assert.notEqual(handle.pid, firstPid);
    assert.equal(isAlive(firstPid), false);
    const result = await handle.waitDone();
    const calls = argvLog(s.log);
    assert.equal(calls.length, 2);
    // 지시문 끝에 목표·실행 표식이 붙는다: 엔진이 죽은 뒤 남은 프로세스가 이 목표의 것인지 알아볼 수 있게
    const steered = 'A 대신 B\n\n[walter g-test r0001-m1-work]';
    assert.deepEqual(calls[1], ['-p', steered, '--output-format', 'stream-json', '--verbose', '--resume', 'sess-fake-001']);
    assert.equal(result.finalMessage, `완료(이어서): ${steered}`);
    assert.equal(result.aborted, false);
    assert.deepEqual(result.filesTouched, ['a.txt', 'a2.txt', 'b.txt', 'b2.txt']);
    // 이미 끝난 뒤의 지시는 다시 띄우지 않는다
    await handle.steer('늦은 지시');
    assert.equal(argvLog(s.log).length, 2);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: stop은 SIGTERM을 보내고 3초 안에 끝나며 aborted=true', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null);
    const pid = handle.pid as number;
    assert.equal(isAlive(pid), true);
    const started = Date.now();
    await handle.stop('abort');
    const result = await handle.waitDone();
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(handle.signals, ['SIGTERM']);
    assert.equal(result.aborted, true);
    assert.equal(result.signal, 'SIGTERM');
    assert.throws(() => process.kill(pid, 0), '프로세스가 남지 않는다');
    assert.equal(sh(s.repo, 'git', ['log', '--oneline']).split('\n').length, 1, '중단은 프로세스 종료까지만: git은 건드리지 않는다');
    assert.ok(fs.existsSync(path.join(s.repo, 'a.txt')), '수행원이 만든 파일도 지우지 않는다');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: SIGTERM을 무시하면 유예 뒤 SIGKILL까지 가고 프로세스가 남지 않는다', async () => {
  const s = setup({ FAKE_IGNORE_TERM: '1' }, [], 300);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.events(0).some((e) => e.kind === 'text' && e.text.includes('mystery')));
    const pid = handle.pid as number;
    await handle.stop('owner');
    const result = await handle.waitDone();
    assert.deepEqual(handle.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.aborted, true);
    assert.throws(() => process.kill(pid, 0));
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: steer로 다시 띄운 프로세스도 stop이 끝내고, steer와 stop이 겹치면 다시 띄우지 않는다', async () => {
  const s = setup({ FAKE_HANG: 'always' });
  try {
    // ① steer가 끝난 직후 stop: 새로 뜬 프로세스까지 남지 않는다
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null);
    const firstPid = handle.pid as number;
    await handle.steer('A 대신 B');
    const secondPid = handle.pid as number;
    assert.notEqual(secondPid, firstPid);
    await until(() => argvLog(s.log).length === 2); // 다시 뜬 프로세스가 실제로 돌기 시작한 뒤
    await handle.stop('abort');
    const result = await handle.waitDone();
    assert.equal(result.aborted, true);
    assert.deepEqual(handle.signals, ['SIGTERM', 'SIGTERM']);
    assert.throws(() => process.kill(firstPid, 0));
    assert.throws(() => process.kill(secondPid, 0));
    assert.equal(argvLog(s.log).length, 2);

    // ② steer와 stop이 동시에: 중단이 이긴다(다시 띄우지 않는다)
    const other = await s.adapter.start(orderFor(s.repo, `${s.runDir}-b`)) as CliWorkerHandle;
    await until(() => other.sessionId !== null);
    const pid = other.pid as number;
    await Promise.all([other.steer('늦은 지시'), other.stop('owner')]);
    assert.equal((await other.waitDone()).aborted, true);
    assert.equal(other.pid, pid, '새 프로세스가 뜨지 않았다');
    assert.throws(() => process.kill(pid, 0));
    assert.equal(argvLog(s.log).length, 3);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 다시 띄우기에 실패한 steer는 정상 종료로 둔갑하지 않는다', async () => {
  const s = setup({ FAKE_HANG: '1' });
  try {
    // 실행 파일을 복사해 쓰다가, steer 직전에 지워 다시 띄우기를 실패시킨다
    const bin = path.join(s.root, 'claude-copy.mjs');
    fs.copyFileSync(fakeBin('fake-claude.mjs'), bin);
    fs.chmodSync(bin, 0o755);
    const adapter = new ClaudeAdapter({ config: { bin, extraArgs: [] }, env: { PATH: process.env.PATH ?? '' }, childEnv: { FAKE_HANG: '1' }, progressMs: 40, graceMs: 3000 });
    const handle = await adapter.start(orderFor(s.repo, s.runDir)) as CliWorkerHandle;
    await until(() => handle.sessionId !== null);
    fs.rmSync(bin);
    await assert.rejects(() => handle.steer('A 대신 B'), /다시 띄우지 못/);
    const result = await handle.waitDone();
    assert.equal(result.aborted, true, '우리가 끊은 실행이다');
    assert.ok(handle.events(0).some((e) => e.kind === 'error' && e.message.includes('다시 띄우지 못')));
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 수행원이 남긴 손자 프로세스가 출력 파이프를 쥐고 있어도 종료를 놓치지 않는다', async () => {
  const pidDir = tmpDir();
  const s = setup({ FAKE_ORPHAN: path.join(pidDir, 'orphan.pid') });
  let orphan = 0;
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir));
    const started = Date.now();
    const result = await handle.waitDone();
    assert.ok(Date.now() - started < 5000, '손자가 파이프를 닫기를 끝없이 기다리지 않는다');
    assert.equal(result.exitCode, 0);
    assert.equal(result.finalMessage, '완료: 파일 2개를 만들었습니다');
    orphan = Number(fs.readFileSync(path.join(pidDir, 'orphan.pid'), 'utf8'));
    assert.ok(orphan > 0);
  } finally {
    if (orphan > 0) { try { process.kill(orphan, 'SIGKILL'); } catch { /* 이미 끝남 */ } }
    rm(pidDir);
    rm(s.root);
  }
});

test('claude 어댑터: 비정상 종료는 실패로 숨기지 않고 exitCode로 남긴다', async () => {
  const s = setup({ FAKE_EXIT: '3' });
  try {
    const result = await (await s.adapter.start(orderFor(s.repo, s.runDir))).waitDone();
    assert.equal(result.exitCode, 3);
    assert.equal(result.aborted, false);
  } finally {
    rm(s.root);
  }
});

test('stream-json 파서: 훅·생각 토큰 같은 시스템 줄은 로그를 채우지 않고, 권한 거부는 따로 모은다', () => {
  const line = (obj: unknown) => parseClaudeLine(JSON.stringify(obj), 't');
  assert.deepEqual(line({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }).events, []);
  assert.deepEqual(line({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', exit_code: 0, output: 'x'.repeat(5000) }).events, []);
  assert.deepEqual(line({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', exit_code: 1, stderr: 'EPERM: mkdir' }).events,
    [{ kind: 'text', at: 't', text: '[hook] SessionStart:startup 실패(exit 1): EPERM: mkdir' }]);
  assert.deepEqual(line({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 2 }).events, [{ kind: 'text', at: 't', text: '[thinking]' }]);
  assert.deepEqual(line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.82 } }).events,
    [{ kind: 'text', at: 't', text: '[rate-limit] allowed_warning seven_day 82%' }]);
  const denied = line({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', message: 'This command requires approval' });
  assert.deepEqual(denied.events, [{ kind: 'error', at: 't', message: '[permission] Bash 실행이 승인되지 않음: This command requires approval' }]);
  const result = line({ type: 'result', is_error: false, result: '검증과 커밋은 하지 못했습니다', permission_denials: [
    { tool_name: 'Bash', tool_input: { command: 'node --test' } }, { tool_name: 'Bash', tool_input: { command: 'git commit -m x' } },
  ] });
  assert.deepEqual(result.denials, ['Bash: node --test', 'Bash: git commit -m x']);
  assert.ok(line({ type: 'system', subtype: 'something_new', detail: 1 }).events[0]?.kind === 'text', '모르는 시스템 줄은 여전히 text로 남긴다');
});

test('stream-json 파서: 생성 중·도구 실행 중 신호는 짧은 표식 한 줄이 된다(살아 있는 수행원이 침묵으로 보이지 않게)', () => {
  const line = (obj: unknown) => parseClaudeLine(JSON.stringify(obj), 't');
  const delta = (d: unknown) => line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: d } }).events;
  // 긴 파일을 쓰는 동안에는 완성된 메시지가 몇 분씩 오지 않는다. 조각이 오는 것이 "쓰는 중"이라는 유일한 신호다
  assert.deepEqual(delta({ type: 'input_json_delta', partial_json: '{"file_path":' }), [{ kind: 'text', at: 't', text: '[writing]' }]);
  assert.deepEqual(delta({ type: 'text_delta', text: '구현을' }), [{ kind: 'text', at: 't', text: '[writing]' }]);
  assert.deepEqual(delta({ type: 'thinking_delta', thinking: '...' }), [{ kind: 'text', at: 't', text: '[thinking]' }]);
  // 조각의 내용은 로그에 싣지 않는다(완성된 메시지가 따로 온다). 조각이 아닌 스트림 줄은 버린다
  assert.deepEqual(line({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } }).events, []);
  assert.deepEqual(line({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }).events, []);
  // 도구 호출이 오래 걸리면 CLI가 30초마다 내는 신호
  assert.deepEqual(line({ type: 'tool_progress', tool_use_id: 'toolu_1-heartbeat-0', tool_name: 'Bash', parent_tool_use_id: 'toolu_1', elapsed_time_seconds: 30, heartbeat: true }).events,
    [{ kind: 'text', at: 't', text: '[running] Bash 30초째' }]);
  assert.deepEqual(line({ type: 'system', subtype: 'task_started', task_id: 'b1', description: 'Run the test suite', is_backgrounded: false, task_type: 'local_bash' }).events,
    [{ kind: 'text', at: 't', text: '[task] 시작: Run the test suite' }]);
  assert.deepEqual(line({ type: 'system', subtype: 'task_started', task_id: 'b2', description: 'Start dev server', is_backgrounded: true, task_type: 'local_bash' }).events,
    [{ kind: 'text', at: 't', text: '[task] 시작(백그라운드): Start dev server' }]);
  assert.deepEqual(line({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', summary: 'Run the test suite' }).events,
    [{ kind: 'text', at: 't', text: '[task] completed: Run the test suite' }]);
});

test('stream-json 파서: 긴 도구 출력은 가운데를 줄이고 끝을 남긴다(테스트 요약 줄은 끝에 있다)', () => {
  const body = `${Array.from({ length: 400 }, (_, i) => `✔ case ${i} (0.1ms)`).join('\n')}\nℹ tests 400\nℹ pass 400\nℹ fail 0`;
  const [event] = parseClaudeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: body }] } }), 't').events;
  assert.ok(event?.kind === 'text');
  assert.ok(event.text.length < 4200, `${body.length}자가 ${event.text.length}자로 줄었다`);
  assert.match(event.text, /^\[result\] ✔ case 0 /);
  assert.match(event.text, /…\[가운데 \d+자 생략\]…/);
  assert.ok(event.text.endsWith('ℹ tests 400\nℹ pass 400\nℹ fail 0'), '문지기가 인용할 요약 줄이 기록에 남는다');
  const [failed] = parseClaudeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: body.replace('fail 0', 'fail 3') }] } }), 't').events;
  assert.ok(failed?.kind === 'error' && failed.message.endsWith('ℹ fail 3'));
});

test('stream-json 파서: 스트림 오류 조각은 버리지 않고 error로 남긴다', () => {
  const events = parseClaudeLine(JSON.stringify({ type: 'stream_event', event: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }), 't').events;
  assert.deepEqual(events, [{ kind: 'error', at: 't', message: '[stream] Overloaded' }]);
});

test('claude 어댑터: 생각과 쓰기가 번갈아 쏟아져도 표식은 종류마다 관찰 주기에 하나다', async () => {
  const s = setup({ FAKE_STREAM: '100', FAKE_STREAM_ALTERNATE: '1' }, ['--include-partial-messages']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir));
    await handle.waitDone();
    const markers = handle.events(0).filter((e) => e.kind === 'text' && (e.text === '[writing]' || e.text === '[thinking]')).length;
    assert.ok(markers >= 2 && markers < 50, `번갈아 온 조각 100줄이 표식 ${markers}줄로 줄었다`);
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 조각이 계속 오면 표식도 계속 남는다(오래 쓰는 수행원이 정체로 보이지 않게)', async () => {
  // 조각 8줄을 관찰 주기(40ms)보다 긴 간격(100ms)으로 낸다: 한 번만 남기고 마는 것이 아니라 주기가 지날 때마다 다시 남아야 한다.
  // (읽는 쪽이 바쁘면 두 줄이 붙어 도착할 수 있어 정확히 8은 아니다)
  const s = setup({ FAKE_STREAM: '8', FAKE_STREAM_GAP_MS: '100' }, ['--include-partial-messages']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir));
    await handle.waitDone();
    const writing = handle.events(0).filter((e) => e.kind === 'text' && e.text === '[writing]').length;
    assert.ok(writing >= 4 && writing <= 8, `0.8초 동안 표식 ${writing}줄`);
  } finally {
    rm(s.root);
  }
});

test('긴 출력 자르기: 조금 넘는 글은 그대로 둔다(줄인 표시가 줄인 양보다 길면 안 된다)', () => {
  assert.equal(clipEnds('x'.repeat(4001)).length, 4001);
  assert.equal(clipEnds('x'.repeat(4000)), 'x'.repeat(4000));
  const cut = clipEnds(`${'a'.repeat(3000)}${'b'.repeat(3000)}`);
  assert.ok(cut.length < 4100 && cut.startsWith('aaa') && cut.endsWith('bbb') && cut.includes('…[가운데 2000자 생략]…'));
});

test('claude 어댑터: 수행원이 대괄호로 시작해 쓴 글도 수행원의 글이다(최종 보고가 없을 때 그 글을 남긴다)', async () => {
  const s = setup({ FAKE_DIE_RUNNING: '1', FAKE_FIRST_TEXT: '[1/3] 저장소 계층을 만들었습니다' });
  try {
    const result = await (await s.adapter.start(orderFor(s.repo, s.runDir))).waitDone();
    assert.equal(result.finalMessage, '[1/3] 저장소 계층을 만들었습니다');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 최종 보고 없이 죽으면 수행원이 마지막으로 쓴 글을 남긴다(표식이나 도구 출력이 아니라)', async () => {
  const s = setup({ FAKE_DIE_RUNNING: '1' });
  try {
    const result = await (await s.adapter.start(orderFor(s.repo, s.runDir))).waitDone();
    assert.equal(result.exitCode, 1);
    assert.equal(result.finalMessage, '작업을 시작합니다');
  } finally {
    rm(s.root);
  }
});

test('claude 어댑터: 쏟아지는 생성 중 조각은 표식 몇 줄로 줄이고, 최종 보고는 그대로다', async () => {
  // 조각 100줄(약 17KB): 가짜 CLI가 곧바로 종료해도 파이프 버퍼 안이라 출력이 잘리지 않는다
  const s = setup({ FAKE_STREAM: '100' }, ['--include-partial-messages']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir));
    const result = await handle.waitDone();
    const writing = handle.events(0).filter((e) => e.kind === 'text' && e.text === '[writing]').length;
    assert.ok(writing >= 1, '쓰는 중이라는 신호는 남는다(진전으로 센다)');
    assert.ok(writing < 50, `조각 100줄이 표식 ${writing}줄로 줄었다`);
    assert.equal(result.finalMessage, '완료: 파일 2개를 만들었습니다');
    // 원문은 그대로 남는다
    assert.equal(fs.readFileSync(path.join(s.runDir, 'stdout.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"stream_event"')).length, 102);
  } finally {
    rm(s.root);
  }
});

test('stream-json 파서: result의 is_error는 error 이벤트, 깨진 줄은 text', () => {
  const failed = parseClaudeLine(JSON.stringify({ type: 'result', is_error: true, result: '권한이 없어 중단' }), 't');
  assert.deepEqual(failed.events, [{ kind: 'error', at: 't', message: '권한이 없어 중단' }]);
  assert.equal(failed.finalMessage, '권한이 없어 중단');
  assert.deepEqual(parseClaudeLine('{"type":"assist', 't').events, [{ kind: 'text', at: 't', text: '{"type":"assist' }]);
  const toolError = parseClaudeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'ENOENT' }] }] } }), 't');
  assert.deepEqual(toolError.events, [{ kind: 'error', at: 't', message: 'ENOENT', from: 'tool' }]);
});

test('stream-json 파서: 도구가 낸 출력에는 출처 표시(from: tool)가 붙고, 수행원이 쓴 글에는 붙지 않는다', () => {
  const line = (obj: unknown) => parseClaudeLine(JSON.stringify(obj), 't');
  const said = line({ type: 'assistant', message: { content: [{ type: 'text', text: '모든 테스트가 통과했습니다' }] } });
  assert.deepEqual(said.events, [{ kind: 'text', at: 't', text: '모든 테스트가 통과했습니다' }]);
  const output = line({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ℹ fail 0' }] }] } });
  assert.deepEqual(output.events, [{ kind: 'text', at: 't', text: '[result] ℹ fail 0', from: 'tool' }]);
  // 0이 아닌 코드로 끝난 명령의 출력(실패한 테스트 등)도 도구가 낸 출력이다
  const failedCommand = line({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'ℹ fail 1' }] }] } });
  assert.deepEqual(failedCommand.events, [{ kind: 'error', at: 't', message: 'ℹ fail 1', from: 'tool' }]);
  // 수행원의 최종 보고는 수행원이 쓴 글이다: 출력을 옮겨 적었어도 도구 출력이 아니다
  assert.deepEqual(line({ type: 'result', is_error: false, result: 'ℹ fail 0' }).events, [{ kind: 'text', at: 't', text: 'ℹ fail 0' }]);
  assert.deepEqual(line({ type: 'result', is_error: true, result: '중단' }).events, [{ kind: 'error', at: 't', message: '중단' }]);
});

test('CLI 집사 러너: claude -p --output-format json의 result를 꺼내 계약 검증까지 통과한다', async () => {
  const root = tmpDir();
  try {
    const reply = path.join(fixturesRoot(), 'butlers', 'brief.json');
    const log = path.join(root, 'argv.log');
    const runner = new CliButlerRunner({
      backend: 'claude', bin: fakeBin('fake-claude.mjs'), model: 'some-model', extraArgs: ['--tools', ''], cwd: root,
      env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_REPLY_FILE: reply, WALTER_ARGV_LOG: log },
    });
    const state = feed([created()]).state;
    const { report } = await consult(runner, intent, ctxFor(state, 'brief'));
    assert.equal(report.doneCriteria.length, 2);
    const argv = argvLog(log)[0] ?? [];
    assert.deepEqual(argv.slice(2), ['--output-format', 'json', '--model', 'some-model', '--tools', '']);
    assert.ok(argv[1]?.startsWith('너는 월터 집사단의 1번 집사'), '시스템 프롬프트를 앞에 붙여 하나의 프롬프트로 보낸다');
    assert.ok(argv[1]?.includes('## 주인 요청 원문'));
    // 시스템 프롬프트 플래그가 있으면 따로 넘긴다(Claude Code 기본 시스템 프롬프트를 대신한다)
    const lean = new CliButlerRunner({
      backend: 'claude', bin: fakeBin('fake-claude.mjs'), model: null, extraArgs: ['--tools', '', '--strict-mcp-config'], cwd: root, systemPromptFlag: '--system-prompt',
      env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_REPLY_FILE: reply, WALTER_ARGV_LOG: log },
    });
    await consult(lean, intent, ctxFor(state, 'brief'));
    const leanArgv = argvLog(log)[1] ?? [];
    assert.ok(leanArgv[1]?.startsWith('## 주인 요청 원문'), '-p에는 사용자 메시지만');
    assert.deepEqual([leanArgv[2], leanArgv[3], leanArgv[4]], ['--output-format', 'json', '--system-prompt']);
    assert.ok(leanArgv[5]?.startsWith('너는 월터 집사단의 1번 집사'));
    assert.deepEqual(leanArgv.slice(6), ['--tools', '', '--strict-mcp-config']);
    assert.deepEqual(unwrapClaudeJson('[{"type":"system"},{"type":"result","result":"{}"}]'), { text: '{}', isError: false });
    assert.deepEqual(unwrapClaudeJson('그냥 글'), { text: '그냥 글', isError: false });
  } finally {
    rm(root);
  }
});

test('CLI 집사 러너: 비정상 종료·타임아웃·실행 파일 없음은 ButlerTransportError', async () => {
  const root = tmpDir();
  try {
    const base = { backend: 'claude' as const, bin: fakeBin('fake-claude.mjs'), model: null, extraArgs: [], cwd: root };
    const req = { role: 'intent' as const, purpose: 'brief' as const, systemPrompt: 's', userMessage: 'u', schemaName: 'TaskBrief', timeoutMs: 5000 };
    await assert.rejects(() => new CliButlerRunner({ ...base, env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_EXIT: '1' } }).run(req),
      (err: unknown) => err instanceof ButlerTransportError && /종료 코드 1/.test(err.message) && /인증 실패 흉내/.test(err.message));
    await assert.rejects(() => new CliButlerRunner({ ...base, env: { PATH: process.env.PATH ?? '', FAKE_BUTLER_SLEEP_MS: '5000' } }).run({ ...req, timeoutMs: 150 }),
      (err: unknown) => err instanceof ButlerTransportError && /150ms/.test(err.message));
    await assert.rejects(() => new CliButlerRunner({ ...base, bin: path.join(root, 'nope') }).run(req), ButlerTransportError);
  } finally {
    rm(root);
  }
});

test('walter init·doctor: --help에 실제로 있는 플래그만 기본값으로 넣고, 없는 수행원은 (없음)으로 표시한다', async () => {
  const root = tmpDir();
  try {
    const env = { PATH: process.env.PATH ?? '', WALTER_CLAUDE_BIN: fakeBin('fake-claude.mjs'), WALTER_CODEX_BIN: path.join(root, 'no-codex'), WALTER_SZ_BIN: fakeBin('fake-claude.mjs') };
    const detected = await detectConfig(DEFAULT_CONFIG, env, ['claude', 'codex', 'butler']);
    // 헤드리스 수행원이 테스트 실행·커밋까지 하려면 auto 모드가 필요하다(acceptEdits로는 셸 명령이 전부 승인 대기에 걸린다)
    // 생성 중 조각도 받는다: 긴 파일을 쓰는 동안 스트림이 몇 분씩 조용해 정체로 오인되는 것을 막는다
    assert.deepEqual(detected.config.adapters.claude.extraArgs, ['--permission-mode', 'auto', '--include-partial-messages']);
    const older = await detectConfig(DEFAULT_CONFIG, { ...env, FAKE_HELP_NO_AUTO: '1', FAKE_HELP_NO_PARTIAL: '1' }, ['claude']);
    assert.deepEqual(older.config.adapters.claude.extraArgs, ['--permission-mode', 'acceptEdits'], '--help에 없는 플래그는 추측하지 않는다');
    assert.deepEqual(detected.config.adapters.codex.extraArgs, [], '설치 안 된 CLI의 플래그는 추측하지 않는다');
    assert.deepEqual(detected.config.butler.extraArgs, ['--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', 'project,local', '--no-session-persistence'],
      '집사 호출은 도구·MCP·스킬·개인 설정 없이, 세션 기록도 남기지 않는다');
    assert.equal(detected.config.butler.systemPromptFlag, '--system-prompt');
    const codexOnly = await detectConfig({ ...DEFAULT_CONFIG, butler: { ...DEFAULT_CONFIG.butler, backend: 'codex' } }, { ...env, WALTER_CODEX_BIN: fakeBin('fake-codex.mjs') }, ['codex', 'butler']);
    assert.deepEqual(codexOnly.config.adapters.codex.extraArgs, ['--json', '--sandbox', 'workspace-write', '--skip-git-repo-check']);
    assert.deepEqual(codexOnly.config.butler.extraArgs, ['--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral']);
    assert.equal(codexOnly.config.butler.systemPromptFlag ?? null, null);
    assert.deepEqual(DEFAULT_CONFIG.adapters.claude.extraArgs, [], '기본 설정 객체는 바꾸지 않는다');

    const out: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line), env, cwd: root };
    assert.equal(await main(['init', '--repo', 'proj'], io), 0);
    const config = JSON.parse(fs.readFileSync(path.join(root, 'proj', '.walter', 'config.json'), 'utf8'));
    assert.deepEqual(config.adapters.claude.extraArgs, ['--permission-mode', 'auto', '--include-partial-messages']);
    assert.match(fs.readFileSync(path.join(root, 'proj', '.walter', 'owner-profile.md'), 'utf8'), /## 취향\n- 결과 보고는 결론부터, 근거는 그다음\./);
    assert.equal(await main(['init', '--repo', 'proj'], io), 0, '두 번 해도 기존 파일을 건드리지 않는다');

    out.length = 0;
    assert.equal(await main(['doctor', '--repo', 'proj'], io), 0, '진단 명령은 없는 것이 있어도 실패하지 않는다');
    const table = out.join('\n');
    assert.match(table, /수행원 claude\s+OK\s+9\.9\.9 \(fake-claude\)/);
    assert.match(table, /수행원 codex\s+\(없음\)/);
    assert.match(table, /수행원 mock\s+OK/);
  } finally {
    rm(root);
  }
});

test('walter가 띄우는 CLI는 부모 Claude Code 세션의 변수를 물려받지 않는다(설정 폴더 같은 주인 환경은 그대로)', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    const envLog = path.join(root, 'env.log');
    // walter를 Claude Code 세션 안에서 실행한 상황을 흉내 낸다
    const parent = {
      PATH: process.env.PATH ?? '', WALTER_ENV_LOG: envLog,
      CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'parent-session', CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/x.sock', CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_PLUGIN_DIRS: '/some/inline/plugin', CLAUDE_PID: '1',
      CLAUDE_CONFIG_DIR: '/owner/profile', WALTER_KEEP_ME: 'yes',
    };
    const worker = new ClaudeAdapter({ config: { bin: fakeBin('fake-claude.mjs'), extraArgs: [] }, env: parent, progressMs: 40, graceMs: 300 });
    await (await worker.start(orderFor(repo, path.join(root, 'runs', 'r1')))).waitDone();
    const butler = new CliButlerRunner({ backend: 'claude', bin: fakeBin('fake-claude.mjs'), model: null, extraArgs: [], cwd: root, env: parent });
    await butler.run({ role: 'intent', purpose: 'brief', systemPrompt: 's', userMessage: 'u', schemaName: 'TaskBrief', timeoutMs: 5000 });
    const seen = fs.readFileSync(envLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    assert.equal(seen.length, 2);
    for (const names of seen) assert.deepEqual(names, ['CLAUDE_CONFIG_DIR', 'WALTER_KEEP_ME'], '부모 세션 표식과 세션용 플러그인 경로는 빠지고, 주인의 설정 폴더는 남는다');
  } finally {
    rm(root);
  }
});
