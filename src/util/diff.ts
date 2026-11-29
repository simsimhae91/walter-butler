import * as fs from 'node:fs';
import * as path from 'node:path';
import { realpath } from './fsx.js';
import { captureSync } from './proc.js';

// 읽기 전용 git 조회만 둔다. 파괴적 명령(reset --hard, clean -fd, push --force, 브랜치 삭제)은 어디에도 없다.

export function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  // --no-optional-locks: 관찰(status)이 인덱스를 고쳐 쓰려고 index.lock을 잡지 않게 한다.
  // 잡으면 같은 순간에 도는 수행원의 git add·commit이 "index.lock exists"로 실패할 수 있다(walter는 몇 초마다 status를 부른다)
  const res = captureSync('git', ['--no-optional-locks', '-C', cwd, ...args], { timeoutMs: 20000 });
  return { ok: res.error === null && res.code === 0, out: res.stdout.trim(), err: (res.error ?? res.stderr).trim() };
}

/** dir이 git 작업 트리의 "최상위"일 때만 true. 상위 저장소 안의 하위 폴더는 false(남의 저장소에 커밋하지 않기 위해). */
export function isRepoRoot(dir: string): boolean {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  return top.ok && realpath(top.out) === realpath(dir);
}

export function headCommit(dir: string): string | null {
  const res = git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return res.ok && res.out ? res.out : null;
}

export function currentBranch(dir: string): string | null {
  const res = git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return res.ok && res.out ? res.out : null;
}

export function statusFiles(dir: string): string[] {
  const res = git(dir, ['status', '--porcelain', '--untracked-files=all']);
  if (!res.ok || !res.out) return [];
  return res.out.split('\n').map((line) => {
    const file = line.slice(3);
    const arrow = file.indexOf(' -> ');
    return (arrow >= 0 ? file.slice(arrow + 4) : file).replace(/^"|"$/g, '');
  }).filter(Boolean);
}

export function isDirty(dir: string): boolean {
  return statusFiles(dir).length > 0;
}

/** base 이후의 커밋 해시(오래된 것부터). base가 없으면 HEAD까지 전부. */
export function commitsSince(dir: string, base: string | null): string[] {
  if (!headCommit(dir)) return [];
  const res = git(dir, ['rev-list', '--reverse', base ? `${base}..HEAD` : 'HEAD']);
  return res.ok && res.out ? res.out.split('\n').filter(Boolean) : [];
}

/** base 이후 커밋된 파일 + 아직 커밋 안 된 변경 파일. */
export function filesChangedSince(dir: string, base: string | null): string[] {
  const names = new Set<string>(statusFiles(dir));
  const head = headCommit(dir);
  if (head && head !== base) {
    const res = base
      ? git(dir, ['diff', '--name-only', `${base}..HEAD`])
      : git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']);
    if (res.ok && res.out) for (const name of res.out.split('\n')) if (name) names.add(name);
  }
  return [...names].sort();
}

export function diffStat(dir: string, base: string | null): string {
  const parts: string[] = [];
  if (base && headCommit(dir) && headCommit(dir) !== base) {
    const res = git(dir, ['diff', '--stat', `${base}..HEAD`]);
    if (res.ok && res.out) parts.push(res.out);
  }
  const pending = statusFiles(dir);
  if (pending.length > 0) parts.push(`커밋되지 않은 변경 ${pending.length}개:\n${pending.map((f) => `  ${f}`).join('\n')}`);
  return parts.join('\n');
}

/** 그 브랜치에만 있는 커밋 수(다른 브랜치에서 닿지 않는 것). 셀 수 없으면 null. */
export function branchCommitCount(repoPath: string, branch: string): number | null {
  const res = git(repoPath, ['rev-list', '--count', branch, '--not', `--exclude=${branch}`, '--branches']);
  return res.ok && /^\d+$/.test(res.out) ? Number(res.out) : null;
}

/** 저장소에 무엇이 있는지 집사에게 보여 줄 파일 목록. git이면 추적+미추적(무시 제외), 아니면 얕게 훑는다. */
export function listRepoFiles(dir: string, max = 150): string {
  let files: string[] = [];
  if (isRepoRoot(dir)) {
    const res = git(dir, ['ls-files', '--cached', '--others', '--exclude-standard']);
    files = res.ok && res.out ? res.out.split('\n').filter(Boolean) : [];
  } else {
    const skip = new Set(['.git', '.walter', 'node_modules', 'dist', '.DS_Store']);
    const walk = (current: string, depth: number): void => {
      if (files.length > max * 4 || depth > 3) return;
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (skip.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else files.push(path.relative(dir, full));
      }
    };
    walk(dir, 0);
  }
  files = files.filter((f) => !f.startsWith('.walter/')).sort();
  const shown = files.slice(0, max);
  return files.length > max ? `${shown.join('\n')}\n[외 ${files.length - max}개 생략]` : shown.join('\n');
}

export interface RepoSnapshot { isGit: boolean; head: string | null; branch: string | null; dirty: boolean }

export function repoSnapshot(dir: string): RepoSnapshot {
  if (!isRepoRoot(dir)) return { isGit: false, head: null, branch: null, dirty: false };
  return { isGit: true, head: headCommit(dir), branch: currentBranch(dir), dirty: isDirty(dir) };
}

/**
 * 작업 공간 준비. 가능하면 worktree(.walter/worktrees/<goalId>) + 브랜치 walter/<goalId>.
 * 커밋이 없는 저장소처럼 worktree를 못 만드는 경우에는 제자리에서 브랜치만 바꾼다.
 */
export function prepareWorkspace(repoPath: string, goalId: string): { workdir: string; branch: string | null; note: string } {
  if (!isRepoRoot(repoPath)) return { workdir: repoPath, branch: null, note: 'git 저장소 최상위가 아니라 제자리에서 작업' };
  const branch = `walter/${goalId}`;
  if (headCommit(repoPath)) {
    const workdir = path.join(repoPath, '.walter', 'worktrees', goalId);
    const added = git(repoPath, ['worktree', 'add', '-q', '-b', branch, workdir, 'HEAD']);
    if (added.ok) return { workdir, branch, note: 'worktree' };
    const switched = git(repoPath, ['switch', '-q', '-c', branch]);
    if (switched.ok) return { workdir: repoPath, branch, note: `worktree 실패(${added.err.split('\n')[0]}), 제자리 브랜치` };
    throw new Error(`작업 브랜치를 만들지 못했습니다: ${added.err || switched.err}`);
  }
  const switched = git(repoPath, ['switch', '-q', '-c', branch]);
  if (!switched.ok) throw new Error(`작업 브랜치를 만들지 못했습니다: ${switched.err}`);
  return { workdir: repoPath, branch, note: '커밋이 없는 저장소라 제자리 브랜치' };
}

/** .walter/를 이 저장소에서만 무시한다(.git/info/exclude). 추적 파일은 건드리지 않는다. */
export function excludeWalterDir(repoPath: string): boolean {
  if (!isRepoRoot(repoPath)) return false;
  const common = git(repoPath, ['rev-parse', '--git-common-dir']);
  if (!common.ok) return false;
  return appendExclude(path.resolve(repoPath, common.out, 'info', 'exclude'));
}

function appendExclude(file: string): boolean {
  try {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.split('\n').some((line) => line.trim() === '.walter/')) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${current.endsWith('\n') || current === '' ? '' : '\n'}.walter/\n`);
    return true;
  } catch {
    return false;
  }
}
