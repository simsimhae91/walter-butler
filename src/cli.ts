#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Store } from './store.js';
import { excludeWalterDir, isRepoRoot } from './util/diff.js';
import { captureSync, probeBin } from './util/proc.js';

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const USAGE = `walter — 7인 집사 오케스트레이터 (로컬 전용)

  walter init    [--repo path]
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
  const store = new Store(repoPath);
  const created = store.init();
  const excluded = excludeWalterDir(repoPath);
  for (const file of created) io.out(`만듦  ${path.relative(io.cwd, file) || file}`);
  if (created.length === 0) io.out(`.walter/가 이미 있습니다 (${store.root}). 기존 파일은 건드리지 않았습니다.`);
  if (excluded) io.out('.git/info/exclude에 .walter/를 추가했습니다(추적 파일은 건드리지 않음).');
  io.out(isRepoRoot(repoPath)
    ? 'git 저장소입니다. walter run은 walter/<goalId> 브랜치를 만들고 .walter/worktrees/<goalId>에서 작업합니다(원래 작업 트리는 그대로 둡니다).'
    : 'git 저장소 최상위가 아닙니다. walter run은 이 폴더에서 바로 작업하고 커밋은 만들지 않습니다.');
  io.out(`프로파일: ${store.profilePath} (직접 고쳐도 됩니다)`);
  return 0;
}

async function cmdDoctor(repoPath: string, io: CliIO): Promise<number> {
  const store = new Store(repoPath);
  const config = store.loadConfig();
  const rows: string[][] = [['항목', '상태', '버전', '경로·비고']];
  rows.push(['node', 'OK', process.version, process.execPath]);
  const git = captureSync('git', ['--version'], { env: io.env });
  rows.push(['git', git.code === 0 ? 'OK' : '(없음)', git.stdout.trim().replace(/^git version /, '') || '-', git.code === 0 ? '' : 'git을 찾지 못함']);
  const bins: Array<['sz' | 'claude' | 'codex', string]> = [
    ['sz', io.env.WALTER_SZ_BIN ?? config.adapters.sz.bin ?? 'claude'],
    ['claude', io.env.WALTER_CLAUDE_BIN ?? config.adapters.claude.bin ?? 'claude'],
    ['codex', io.env.WALTER_CODEX_BIN ?? config.adapters.codex.bin ?? 'codex'],
  ];
  for (const [id, bin] of bins) {
    const probe = await probeBin(bin, io.env);
    rows.push([`수행원 ${id}`, probe.available ? 'OK' : '(없음)', probe.version ?? '-', probe.detail]);
  }
  rows.push(['수행원 mock', 'OK', '내장', '테스트·데모용']);
  rows.push(['집사 두뇌', config.butler.backend, config.butler.model ?? '(기본 모델)', store.exists() ? store.configPath : '.walter/ 없음 — walter init']);
  for (const line of table(rows)) io.out(line);
  return 0;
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
      io.err(USAGE);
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
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
