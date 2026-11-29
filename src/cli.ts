#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveAdapter } from './adapters/index.js';
import { Orchestrator, UsageError } from './orchestrator.js';
import { renderStatus } from './report.js';
import { CorruptError, Store } from './store.js';
import type { ButlerBackend, WorkerId } from './types.js';
import { LockedError, readText } from './util/fsx.js';
import { excludeWalterDir, isRepoRoot } from './util/diff.js';
import { captureSync } from './util/proc.js';
import { RealClock } from './util/time.js';

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

const USAGE = `walter — 7인 집사 오케스트레이터 (로컬 전용)

  walter init    [--repo path]
  walter run     <요청문> [--repo path] [--worker sz,claude,codex,mock] [--backend claude|codex|mock]
                 [--dry-run] [--max-hours N] [--allow-dirty] [--attach 파일]...
  walter resume  [goalId] [--repo path]
  walter approve <questionId> [--choose N] [--note "..."] [--resume] [--repo path]
  walter status  [goalId] [--json] [--repo path]
  walter steer   <문구> [--goal id] [--abort] [--repo path]
  walter retro   [goalId] [--feedback "좋다/별로/이건 빼줘"] [--repo path]
  walter doctor  [--repo path]

종료 코드: 0 완료 · 3 주인 결정 대기 · 4 중단/차단 · 2 사용법·IO·복구 오류`;

function table(rows: string[][]): string[] {
  const width = (s: string): number => [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  const cols = rows[0]?.length ?? 0;
  const widths = Array.from({ length: cols }, (_, c) => Math.max(...rows.map((r) => width(r[c] ?? ''))));
  return rows.map((r) => r.map((cell, c) => cell + ' '.repeat((widths[c] ?? 0) - width(cell))).join('  ').trimEnd());
}

export function resolveRepo(repo: string | undefined, io: CliIO): string {
  return path.resolve(io.cwd, repo ?? '.');
}

async function cmdInit(repoPath: string, io: CliIO): Promise<number> {
  fs.mkdirSync(repoPath, { recursive: true });
  const orch = new Orchestrator({ repoPath, out: io.out, env: io.env });
  const { created, notes } = await orch.ensureInit(['claude', 'codex', 'sz', 'butler']);
  const excluded = excludeWalterDir(repoPath);
  for (const file of created) {
    const relative = path.relative(io.cwd, file);
    io.out(`만듦  ${relative && !relative.startsWith('..') ? relative : file}`);
  }
  if (created.length === 0) io.out(`.walter/가 이미 있습니다 (${orch.store.root}). 기존 파일은 건드리지 않았습니다.`);
  for (const note of notes) io.out(`설정  ${note}`);
  if (notes.length > 0) io.out(`      바꾸려면 ${orch.store.configPath}의 extraArgs를 고치세요.`);
  if (excluded) io.out('.git/info/exclude에 .walter/를 추가했습니다(추적 파일은 건드리지 않음).');
  io.out(isRepoRoot(repoPath)
    ? 'git 저장소입니다. walter run은 walter/<goalId> 브랜치를 만들고 .walter/worktrees/<goalId>에서 작업합니다(원래 작업 트리는 그대로 둡니다).'
    : 'git 저장소 최상위가 아닙니다. walter run은 이 폴더에서 바로 작업하고 커밋은 만들지 않습니다.');
  io.out(`프로파일: ${orch.store.profilePath} (직접 고쳐도 됩니다)`);
  return 0;
}

async function cmdDoctor(repoPath: string, io: CliIO): Promise<number> {
  const store = new Store(repoPath);
  const config = store.loadConfig();
  const rows: string[][] = [['항목', '상태', '버전', '경로·비고']];
  rows.push(['node', 'OK', process.version, process.execPath]);
  const git = captureSync('git', ['--version'], { env: io.env });
  rows.push(['git', git.code === 0 ? 'OK' : '(없음)', git.stdout.trim().replace(/^git version /, '') || '-', git.code === 0 ? '' : 'git을 찾지 못함']);
  const deps = { config, env: io.env, clock: new RealClock(), repoPath };
  for (const id of ['sz', 'claude', 'codex', 'mock'] as const) {
    const probe = await resolveAdapter(id, deps).probe();
    const args = id === 'mock' ? '' : ` · extraArgs: ${config.adapters[id].extraArgs.join(' ') || '(없음)'}`;
    rows.push([`수행원 ${id}`, probe.available ? 'OK' : '(없음)', probe.version ?? '-', `${probe.detail}${probe.available ? args : ''}`]);
  }
  rows.push(['집사 두뇌', config.butler.backend, config.butler.model ?? '(기본 모델)',
    store.exists() ? `${store.configPath} · extraArgs: ${config.butler.extraArgs.map((a) => a || '""').join(' ') || '(없음)'}` : '.walter/ 없음 — walter init']);
  for (const line of table(rows)) io.out(line);
  return 0;
}

/** 지금 돌고 있는 오케스트레이터. SIGINT/SIGTERM에서 수행원을 정리할 때 쓴다. */
let active: Orchestrator | null = null;

function orchestrator(repoPath: string, io: CliIO): Orchestrator {
  active = new Orchestrator({ repoPath, out: io.out, env: io.env });
  return active;
}

async function cmdRun(rest: string[], io: CliIO): Promise<number> {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      worker: { type: 'string' },
      backend: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'max-hours': { type: 'string' },
      'allow-dirty': { type: 'boolean' },
      attach: { type: 'string', multiple: true },
    },
  });
  const request = positionals.join(' ').trim();
  if (!request) throw new UsageError('요청문이 필요합니다: walter run "<요청문>"');
  const maxHours = values['max-hours'] === undefined ? undefined : Number(values['max-hours']);
  if (maxHours !== undefined && !(maxHours > 0)) throw new UsageError(`--max-hours는 0보다 큰 숫자여야 합니다 (${values['max-hours']})`);
  if (values.backend !== undefined && !['claude', 'codex', 'mock'].includes(values.backend)) {
    throw new UsageError(`--backend는 claude, codex, mock 중 하나여야 합니다 (${values.backend})`);
  }
  const workers = values.worker?.split(',').map((w) => w.trim()).filter(Boolean) as WorkerId[] | undefined;
  const { code } = await orchestrator(resolveRepo(values.repo, io), io).start(request, {
    ...(workers ? { workers } : {}),
    ...(values.backend ? { backend: values.backend as ButlerBackend } : {}),
    ...(maxHours !== undefined ? { maxHours } : {}),
    dryRun: values['dry-run'] ?? false,
    allowDirty: values['allow-dirty'] ?? false,
    attach: (values.attach ?? []).map((file) => path.resolve(io.cwd, file)),   // 상대 경로는 명령을 친 폴더 기준
  });
  return code;
}

export async function main(argv: string[], partial: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = {
    out: partial.out ?? ((line) => process.stdout.write(`${line}\n`)),
    err: partial.err ?? ((line) => process.stderr.write(`${line}\n`)),
    env: partial.env ?? process.env,
    cwd: partial.cwd ?? process.cwd(),
  };
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'init': {
        const { values } = parseArgs({ args: rest, options: { repo: { type: 'string' } }, allowPositionals: false });
        return await cmdInit(resolveRepo(values.repo, io), io);
      }
      case 'run':
        return await cmdRun(rest, io);
      case 'resume': {
        const { values, positionals } = parseArgs({ args: rest, options: { repo: { type: 'string' } }, allowPositionals: true });
        return (await orchestrator(resolveRepo(values.repo, io), io).resume(positionals[0])).code;
      }
      case 'approve': {
        const { values, positionals } = parseArgs({
          args: rest, allowPositionals: true,
          options: { repo: { type: 'string' }, choose: { type: 'string' }, note: { type: 'string' }, resume: { type: 'boolean' }, goal: { type: 'string' } },
        });
        const questionId = positionals[0];
        if (!questionId) throw new UsageError('질문 id가 필요합니다: walter approve <questionId> --choose N');
        const outcome = await orchestrator(resolveRepo(values.repo, io), io)
          .answer(questionId, values.choose ?? null, values.note ?? null, { resume: values.resume ?? false, ...(values.goal ? { goalId: values.goal } : {}) });
        return outcome.code;
      }
      case 'status': {
        const { values, positionals } = parseArgs({ args: rest, options: { repo: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true });
        const orch = new Orchestrator({ repoPath: resolveRepo(values.repo, io), out: io.out, env: io.env });
        const { state, lines } = orch.status(positionals[0]);
        io.out(values.json ? JSON.stringify(state, null, 2) : renderStatus(state, lines, new Date()));
        return 0;
      }
      case 'steer': {
        const { values, positionals } = parseArgs({
          args: rest, allowPositionals: true,
          options: { repo: { type: 'string' }, goal: { type: 'string' }, abort: { type: 'boolean' } },
        });
        const text = positionals.join(' ').trim() || (values.abort ? '주인이 중단을 요청함' : '');
        if (!text) throw new UsageError('지시 문구가 필요합니다: walter steer "<문구>"');
        new Orchestrator({ repoPath: resolveRepo(values.repo, io), out: io.out, env: io.env })
          .steer(text, { abort: values.abort ?? false, ...(values.goal ? { goalId: values.goal } : {}) });
        return 0;
      }
      case 'retro': {
        const { values, positionals } = parseArgs({ args: rest, options: { repo: { type: 'string' }, feedback: { type: 'string' } }, allowPositionals: true });
        const orch = orchestrator(resolveRepo(values.repo, io), io);
        if (values.feedback === undefined) {
          // 피드백 없이 부르면 지난 회고를 보여 주기만 한다
          const { state } = orch.status(positionals[0]);
          io.out(readText(orch.store.goalFile(state.goalId, 'retro.md')) ?? `아직 회고가 없습니다 (${state.phase}). 끝난 목표에: walter retro --feedback "..."`);
          return 0;
        }
        const outcome = await orch.feedback(values.feedback, positionals[0]);
        return outcome.code === 0 ? 0 : outcome.code;
      }
      case 'doctor': {
        const { values } = parseArgs({ args: rest, options: { repo: { type: 'string' } }, allowPositionals: false });
        return await cmdDoctor(resolveRepo(values.repo, io), io);
      }
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`모르는 명령입니다: ${command}`);
    }
  } catch (err) {
    const error = err as Error & { code?: string };
    if (error instanceof UsageError || error.code?.startsWith('ERR_PARSE_ARGS')) {
      io.err(`사용법 오류: ${error.message}`);
      if (error.code?.startsWith('ERR_PARSE_ARGS')) io.err(USAGE);
    } else if (error instanceof CorruptError) {
      io.err(`복구 오류(CORRUPT): ${error.message}. 상태는 바꾸지 않았습니다.`);
    } else if (error instanceof LockedError) {
      io.err(`오류: ${error.message}. 그 실행이 끝난 뒤 다시 시도하세요.`);
    } else {
      io.err(`오류: ${error.message}`);
    }
    return 2;
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      // 띄워 둔 수행원을 남기지 않는다. 상태는 파일에 있으니 walter resume으로 이어 갈 수 있다.
      void (active?.shutdown() ?? Promise.resolve()).finally(() => process.exit(130));
    });
  }
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
