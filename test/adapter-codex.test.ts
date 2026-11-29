import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { CodexAdapter } from '../src/adapters/index.js';
import type { CliWorkerHandle } from '../src/adapters/cliworker.js';
import { parseCodexLine } from '../src/adapters/codex.js';
import { Orchestrator } from '../src/orchestrator.js';
import { isAlive } from '../src/util/proc.js';
import { argvLog, fakeBin, gitRepo, orderFor, rm, tmpDir, until } from './helpers/tmp.js';

function setup(extraArgs: string[], childEnv: Record<string, string> = {}) {
  const root = tmpDir();
  const repo = gitRepo(root);
  const runDir = path.join(root, 'runs', 'r0001-m1-work');
  const log = path.join(root, 'argv.log');
  const adapter = new CodexAdapter({
    config: { bin: fakeBin('fake-codex.mjs'), extraArgs },
    env: { PATH: process.env.PATH ?? '' },
    childEnv: { WALTER_ARGV_LOG: log, ...childEnv },
    progressMs: 40, graceMs: 3000,
  });
  return { root, repo, runDir, log, adapter };
}

test('codex 어댑터: probe는 codex --version을 읽는다', async () => {
  const s = setup([]);
  try {
    assert.equal((await s.adapter.probe()).version, 'codex-cli 9.9.9 (fake)');
    assert.equal((await new CodexAdapter({ config: { bin: path.join(s.root, 'nope') }, env: { PATH: '' } }).probe()).available, false);
  } finally {
    rm(s.root);
  }
});

test('codex 어댑터(--json): 신형 item·구형 msg·JSON 아닌 줄이 섞여도 실패하지 않고 이벤트가 된다', async () => {
  const s = setup(['--json']);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'codex', 'c.txt를 만들어라')) as CliWorkerHandle;
    const result = await handle.waitDone();
    const events = handle.events(0).filter((e) => e.kind !== 'progress');
    assert.deepEqual(events.map((e) => e.kind), ['init', 'tool', 'text', 'text', 'text', 'text', 'text', 'exit']);
    assert.equal(handle.sessionId, 'th-fake-1');
    assert.deepEqual(events[1], { kind: 'tool', at: events[1]?.at, name: 'exec', summary: 'npm test' });
    const texts = events.filter((e) => e.kind === 'text').map((e) => (e.kind === 'text' ? e.text : ''));
    assert.deepEqual(texts.slice(0, 3), ['[result] exit 0 tests 3 passed', '구형 형식의 메시지', 'JSON이 아닌 줄도 섞여 나온다']);
    assert.ok(texts[3]?.includes('unknown.event'), '모르는 형식은 줄 전체를 text로');
    assert.equal(result.exitCode, 0);
    assert.equal(result.finalMessage, '완료: codex 작업 끝');
    assert.deepEqual(result.filesTouched, ['c.txt']);
    assert.deepEqual(argvLog(s.log)[0], ['exec', 'c.txt를 만들어라', '--json']);
  } finally {
    rm(s.root);
  }
});

test('codex 어댑터(텍스트 모드): 줄마다 text 이벤트가 되고 마지막 줄이 최종 보고다', async () => {
  const s = setup([]);
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'codex'));
    const result = await handle.waitDone();
    const texts = handle.events(0).filter((e) => e.kind === 'text').map((e) => (e.kind === 'text' ? e.text : ''));
    assert.deepEqual(texts, ['작업을 시작합니다', 'tests 3 passed', '완료: codex 작업 끝(텍스트)']);
    assert.equal(result.exitCode, 0);
    assert.equal(result.finalMessage, '완료: codex 작업 끝(텍스트)');
    assert.equal(fs.readFileSync(path.join(s.runDir, 'stdout.jsonl'), 'utf8').split('\n').filter(Boolean).length, 3);
  } finally {
    rm(s.root);
  }
});

test('codex 어댑터: steer는 새 프로세스로 다시 띄우고, 이전 로그 꼬리와 지시문이 프롬프트에 들어간다', async () => {
  const s = setup(['--json'], { FAKE_HANG: '1' });
  try {
    const handle = await s.adapter.start(orderFor(s.repo, s.runDir, 'codex', 'c.txt를 만들어라')) as CliWorkerHandle;
    await until(() => handle.events(0).some((e) => e.kind === 'text' && e.text.includes('unknown.event')));
    const firstPid = handle.pid as number;
    await handle.steer('테스트부터 고쳐라');
    assert.equal(isAlive(firstPid), false);
    const result = await handle.waitDone();
    const calls = argvLog(s.log);
    assert.equal(calls.length, 2);
    const prompt = calls[1]?.[1] ?? '';
    assert.ok(!calls[1]?.includes('--resume'), 'codex에는 --resume을 쓰지 않는다');
    assert.ok(prompt.startsWith('c.txt를 만들어라'));
    assert.match(prompt, /## 지금까지의 로그\(꼬리\)\n[\s\S]*\[result\] exit 0 tests 3 passed/);
    assert.match(prompt, /## 새 지시\n테스트부터 고쳐라$/);
    assert.equal(result.finalMessage, '완료: 새 지시대로 끝냈습니다');
    assert.deepEqual(handle.signals, ['SIGTERM']);
    assert.equal(result.aborted, false);
  } finally {
    rm(s.root);
  }
});

test('codex 파서: 오류 줄은 error 이벤트, task_complete는 최종 보고', () => {
  assert.deepEqual(parseCodexLine(JSON.stringify({ type: 'error', message: 'rate limit' }), 't').events, [{ kind: 'error', at: 't', message: 'rate limit' }]);
  assert.deepEqual(parseCodexLine(JSON.stringify({ id: '1', msg: { type: 'exec_command_begin', command: ['npm', 'test'] } }), 't').events, [{ kind: 'tool', at: 't', name: 'exec', summary: 'npm test' }]);
  assert.equal(parseCodexLine(JSON.stringify({ id: '2', msg: { type: 'task_complete', last_agent_message: '끝' } }), 't').finalMessage, '끝');
  assert.deepEqual(parseCodexLine('평범한 줄', 't').events, [{ kind: 'text', at: 't', text: '평범한 줄' }]);
});

test('codex 파서: 명령이 낸 출력에는 출처 표시(from: tool)가 붙고, 에이전트가 쓴 글에는 붙지 않는다', () => {
  const done = parseCodexLine(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: 'ℹ fail 0' } }), 't');
  assert.deepEqual(done.events, [{ kind: 'text', at: 't', text: '[result] exit 0 ℹ fail 0', from: 'tool' }]);
  const old = parseCodexLine(JSON.stringify({ id: '1', msg: { type: 'exec_command_end', exit_code: 1, stdout: 'ℹ fail 1' } }), 't');
  assert.deepEqual(old.events, [{ kind: 'text', at: 't', text: '[result] exit 1 ℹ fail 1', from: 'tool' }]);
  // 긴 출력은 가운데를 줄이고 끝(요약 줄)을 남긴다
  const long = `${'x'.repeat(9000)}\nℹ fail 0`;
  const clipped = parseCodexLine(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: long } }), 't').events[0];
  assert.ok(clipped?.kind === 'text' && clipped.text.length < 4300 && clipped.text.endsWith('ℹ fail 0') && /…\[가운데 \d+자 생략\]…/.test(clipped.text));
  const said = parseCodexLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '테스트가 통과했습니다' } }), 't');
  assert.deepEqual(said.events, [{ kind: 'text', at: 't', text: '테스트가 통과했습니다' }]);
});

test('--backend codex: 설정의 집사 플래그가 claude용이어도 codex에는 codex의 플래그만 넘긴다', async () => {
  const root = tmpDir();
  try {
    const repo = gitRepo(root);
    const log = path.join(root, 'argv.log');
    const out: string[] = [];
    const env = { PATH: process.env.PATH ?? '', WALTER_CLAUDE_BIN: fakeBin('fake-claude.mjs'), WALTER_CODEX_BIN: fakeBin('fake-codex.mjs'), WALTER_ARGV_LOG: log };
    const orch = new Orchestrator({ repoPath: repo, out: (line) => out.push(line), env });
    // .walter/가 없는 채로 시작한다: 설정은 기본 집사(claude)의 플래그로 만들어진다
    const { code } = await orch.start('요청', { workers: ['mock'], backend: 'codex', dryRun: true });
    const config = JSON.parse(fs.readFileSync(path.join(repo, '.walter', 'config.json'), 'utf8'));
    assert.equal(config.butler.backend, 'claude');
    assert.ok(config.butler.extraArgs.includes('--tools'), '설정에 남은 것은 claude용 플래그다');

    const calls = argvLog(log).filter((argv) => argv[0] === 'exec' && !argv.includes('--help'));
    assert.ok(calls.length > 0, '집사 두뇌로 codex exec를 불렀다');
    for (const argv of calls) {
      assert.deepEqual(argv.slice(2), ['--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral'], 'codex --help에서 확인한 플래그만');
      assert.ok(argv[1]?.startsWith('너는 월터 집사단의 1번 집사'), '시스템 프롬프트는 앞에 붙여 한 프롬프트로');
    }
    assert.ok(out.some((line) => line.startsWith('[init]') && line.includes('집사 두뇌 codex') && line.includes('--sandbox read-only')), out.join('\n'));
    // 가짜 codex는 JSON을 내지 않으므로 집사 출력 검증에서 멈춘다(전송 오류가 아니다: 플래그는 받아들여졌다)
    assert.equal(code, 4);
    assert.ok(out.some((line) => line.includes('TaskBrief 검증 실패')), out.join('\n'));
  } finally {
    rm(root);
  }
});
