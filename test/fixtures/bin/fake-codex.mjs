#!/usr/bin/env node
// 테스트용 가짜 codex CLI. `codex exec <prompt> [--json]`만 흉내 낸다.
//   WALTER_ARGV_LOG   호출마다 argv를 한 줄(JSON)로 덧붙일 파일
//   FAKE_HANG=1       첫 실행은 끝내지 않고 신호를 기다린다("## 새 지시"가 든 재실행은 끝낸다)
import { appendFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const env = process.env;
if (env.WALTER_ARGV_LOG) appendFileSync(env.WALTER_ARGV_LOG, `${JSON.stringify(argv)}\n`);

if (argv.includes('--version')) {
  console.log('codex-cli 9.9.9 (fake)');
  process.exit(0);
}
if (argv.includes('--help')) {
  console.log('  -s, --sandbox <SANDBOX_MODE>  [possible values: read-only, workspace-write, danger-full-access]\n      --skip-git-repo-check\n      --ephemeral\n      --json');
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const prompt = argv[0] === 'exec' ? argv[1] ?? '' : '';
const steered = prompt.includes('## 새 지시');
const say = (text) => process.stdout.write(`${text}\n`);

if (argv.includes('--json')) {
  const emit = (obj) => say(JSON.stringify(obj));
  emit({ type: 'thread.started', thread_id: 'th-fake-1' });
  emit({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } });
  emit({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: 'tests 3 passed' } });
  emit({ id: '7', msg: { type: 'agent_message', message: '구형 형식의 메시지' } });
  say('JSON이 아닌 줄도 섞여 나온다');
  emit({ type: 'unknown.event', detail: 'x' });
  writeFileSync(steered ? 'c2.txt' : 'c.txt', 'c\n');
  if (env.FAKE_HANG && !steered) await sleep(600000);
  emit({ type: 'item.completed', item: { type: 'agent_message', text: steered ? '완료: 새 지시대로 끝냈습니다' : '완료: codex 작업 끝' } });
} else {
  say('작업을 시작합니다');
  say('tests 3 passed');
  writeFileSync(steered ? 'c2.txt' : 'c.txt', 'c\n');
  if (env.FAKE_HANG && !steered) await sleep(600000);
  say(steered ? '완료: 새 지시대로 끝냈습니다(텍스트)' : '완료: codex 작업 끝(텍스트)');
}
process.exit(0);
