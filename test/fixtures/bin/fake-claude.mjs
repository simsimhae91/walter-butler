#!/usr/bin/env node
// 테스트용 가짜 claude CLI. 네트워크도 모델도 없다. 환경변수로 동작을 바꾼다.
//   WALTER_ARGV_LOG     호출마다 argv를 한 줄(JSON)로 덧붙일 파일
//   FAKE_COMMIT=1       만든 파일을 git 커밋한다
//   FAKE_HANG=1         첫 실행은 끝내지 않고 신호를 기다린다(--resume 실행은 끝낸다). 'always'면 --resume 실행도 기다린다
//   FAKE_IGNORE_TERM=1  SIGTERM을 무시한다
//   FAKE_SZ=1           .sz/log 3줄과 .sz/contract.json을 쓴다
//   FAKE_EXIT=N         종료 코드
//   FAKE_STREAM=N       --include-partial-messages를 받았을 때 생성 중 조각(stream_event) 줄을 N개 쏟아 낸다
//   FAKE_STREAM_ALTERNATE=1 조각을 생각(thinking_delta)과 쓰기(text_delta)로 번갈아 낸다
//   FAKE_STREAM_GAP_MS=N    조각 사이에 N ms씩 쉰다
//   FAKE_DIE_RUNNING=1      도구 호출 도중(진행 신호만 낸 채) 최종 보고 없이 종료 코드 1로 죽는다
//   FAKE_FIRST_TEXT=문구    수행원이 처음에 쓰는 글을 바꾼다
//   FAKE_HELP_NO_PARTIAL=1  --help에서 --include-partial-messages를 뺀다(옛 CLI 흉내)
//   FAKE_ORPHAN=<파일>  출력 파이프를 물려받은 손자 프로세스를 남기고(새 세션), 그 pid를 파일에 적는다
//   FAKE_BUTLER_REPLY_FILE / FAKE_BUTLER_EXIT / FAKE_BUTLER_SLEEP_MS   --output-format json(집사 두뇌) 모드
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const env = process.env;
if (env.WALTER_ARGV_LOG) appendFileSync(env.WALTER_ARGV_LOG, `${JSON.stringify(argv)}\n`);
// 자식이 물려받은 CLAUDE*·WALTER_KEEP* 변수 이름을 남긴다(값은 남기지 않는다)
if (env.WALTER_ENV_LOG) appendFileSync(env.WALTER_ENV_LOG, `${JSON.stringify(Object.keys(env).filter((k) => /^(CLAUDE|WALTER_KEEP)/.test(k)).sort())}\n`);

if (argv.includes('--version')) {
  console.log('9.9.9 (fake-claude)');
  process.exit(0);
}
if (argv.includes('--help')) {
  console.log([
    env.FAKE_HELP_NO_AUTO ? '  --permission-mode <mode>  (choices: "acceptEdits", "plan")' : '  --permission-mode <mode>  (choices: "acceptEdits", "auto", "plan")',
    ...(env.FAKE_HELP_NO_PARTIAL ? [] : ['  --include-partial-messages  Include partial message chunks as they arrive']),
    '  --tools <tools...>  "" for none',
    '  --strict-mcp-config',
    '  --disable-slash-commands',
    '  --setting-sources <sources>  (user, project, local)',
    '  --no-session-persistence',
    '  --system-prompt <prompt>',
    '  -r, --resume [value]',
  ].join('\n'));
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const prompt = valueOf('-p') ?? '';
const resume = valueOf('--resume');

if (valueOf('--output-format') === 'json') {
  if (env.FAKE_BUTLER_SLEEP_MS) await sleep(Number(env.FAKE_BUTLER_SLEEP_MS));
  if (env.FAKE_BUTLER_EXIT) {
    process.stderr.write('fake-claude: 인증 실패 흉내\n');
    process.exit(Number(env.FAKE_BUTLER_EXIT));
  }
  const reply = env.FAKE_BUTLER_REPLY_FILE ? readFileSync(env.FAKE_BUTLER_REPLY_FILE, 'utf8') : '{"ok":true}';
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 'sess-butler' }));
  process.exit(0);
}

if (env.FAKE_IGNORE_TERM) process.on('SIGTERM', () => {});

const session = resume ?? 'sess-fake-001';
emit({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd() });
emit({ type: 'assistant', message: { content: [{ type: 'text', text: resume ? `이어서 진행: ${prompt}` : env.FAKE_FIRST_TEXT ?? '작업을 시작합니다' }] }, session_id: session });

if (env.FAKE_SZ) {
  mkdirSync('.sz', { recursive: true });
  for (const line of ['dive: 화면 1 분석', 'dive: 유저 플로우 정리', 'build: 계약 작성']) appendFileSync('.sz/log', `${line}\n`);
  writeFileSync('.sz/contract.json', '{"screens":1}\n');
}

if (env.FAKE_STREAM && argv.includes('--include-partial-messages')) {
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_fake' } }, session_id: session });
  for (let i = 0; i < Number(env.FAKE_STREAM); i++) {
    const delta = env.FAKE_STREAM_ALTERNATE && i % 2 === 0 ? { type: 'thinking_delta', thinking: `생각 ${i}` } : { type: 'input_json_delta', partial_json: `조각 ${i}` };
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta }, session_id: session });
    if (env.FAKE_STREAM_GAP_MS) await sleep(Number(env.FAKE_STREAM_GAP_MS));
  }
  emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, session_id: session });
}
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'a.txt' } }] }, session_id: session });
writeFileSync(resume ? 'a2.txt' : 'a.txt', 'a\n');
writeFileSync(resume ? 'b2.txt' : 'b.txt', 'b\n');
if (env.FAKE_COMMIT) {
  execFileSync('git', ['add', '-A']);
  execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@walter.local', 'commit', '-q', '-m', 'feat: fake work']);
}
emit({ type: 'user', message: { content: [{ type: 'tool_result', content: 'tests 2, pass 2, fail 0' }] } });
if (env.FAKE_DIE_RUNNING) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm run build' } }] }, session_id: session });
  emit({ type: 'tool_progress', tool_use_id: 'toolu_fake-heartbeat-0', tool_name: 'Bash', elapsed_time_seconds: 30, heartbeat: true, session_id: session });
  process.exit(1);
}
emit({ type: 'mystery', payload: 42 });
if (env.FAKE_ORPHAN) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  writeFileSync(env.FAKE_ORPHAN, String(child.pid));
  child.unref();
}

if (env.FAKE_HANG && (!resume || env.FAKE_HANG === 'always')) await sleep(600000);
if (env.FAKE_IGNORE_TERM) await sleep(600000);
if (env.FAKE_SLEEP_MS) await sleep(Number(env.FAKE_SLEEP_MS));

emit({ type: 'result', subtype: 'success', is_error: false, result: resume ? `완료(이어서): ${prompt}` : '완료: 파일 2개를 만들었습니다', session_id: session });
process.exit(env.FAKE_EXIT ? Number(env.FAKE_EXIT) : 0);
