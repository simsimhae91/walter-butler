import * as path from 'node:path';
import { hash8 } from './ids.js';

// 집사 프롬프트에 맥락을 인라인하는 규칙(§9.4). 조용히 자르지 않고, 비밀값은 넣지 않는다.

export const INLINE_MAX_LINES = 200;
export const INLINE_MAX_BYTES = 8 * 1024;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '***'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***'],
  [/((?:api[_-]?key|access[_-]?key|secret|token|passwd|password|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1***'],
];

const RESIDUAL = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b/;

export function maskSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function hasResidualSecret(text: string): boolean {
  return RESIDUAL.test(text);
}

export function isEnvFile(file: string): boolean {
  const base = path.basename(file);
  return base === '.env' || base.startsWith('.env.') || base.endsWith('.env');
}

/** 로그·diff: 마지막 200줄 또는 8KB 중 먼저 닿는 쪽. 잘랐으면 본문에 생략 표시를 남긴다. */
export function tailClip(text: string, maxLines = INLINE_MAX_LINES, maxBytes = INLINE_MAX_BYTES): string {
  const lines = text.replace(/\n+$/, '').split('\n');
  let kept = lines.slice(-maxLines);
  let bytes = Buffer.byteLength(kept.join('\n'));
  while (bytes > maxBytes && kept.length > 1) {
    bytes -= Buffer.byteLength(kept[0] ?? '') + 1;
    kept = kept.slice(1);
  }
  let body = kept.join('\n');
  if (Buffer.byteLength(body) > maxBytes) body = `[줄 앞부분 생략]${body.slice(-maxBytes)}`;
  const omitted = lines.length - kept.length;
  return maskSecrets(omitted > 0 ? `[앞 ${omitted}줄 생략]\n${body}` : body);
}

/** 파일: 8KB를 넘으면 앞 4KB + [중략] + 뒤 2KB. .env와 비밀값이 남는 파일은 뺀다. */
export function inlineFile(file: string, content: string): string {
  if (isEnvFile(file)) return `### ${file}\n[비밀값 포함으로 제외]`;
  let body = content;
  if (Buffer.byteLength(body) > INLINE_MAX_BYTES) {
    const head = Buffer.from(body).subarray(0, 4096).toString('utf8');
    const tail = Buffer.from(body).subarray(-2048).toString('utf8');
    body = `${head}\n[중략]\n${tail}`;
  }
  const masked = maskSecrets(body);
  if (hasResidualSecret(masked)) return `### ${file}\n[비밀값 포함으로 제외]`;
  return `### ${file}\n${masked}`;
}

/** 오류 서명: 숫자·경로·해시를 지우고 해시한다. 같은 실패가 반복되는지 세는 용도. */
export function errorSignature(line: string): string {
  const normalized = line
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, '#')
    .replace(/(?:[a-z]:)?[\\/][^\s:'")]+/g, '<path>')
    .replace(/[\w.-]+\/[\w./-]+/g, '<path>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
  return hash8(normalized);
}

const ERROR_LIKE = /\b(error|exception|traceback|failed|failure|fatal|panic|cannot|enoent|eacces)\b|오류|에러|실패|예외/i;

export function looksLikeError(line: string): boolean {
  return ERROR_LIKE.test(line);
}

/** 마지막 200줄에서 가장 최근 오류 서명과 그 반복 횟수. */
export function latestErrorRepeat(lines: string[]): { signature: string | null; repeats: number } {
  const recent = lines.slice(-INLINE_MAX_LINES).filter(looksLikeError);
  const last = recent[recent.length - 1];
  if (last === undefined) return { signature: null, repeats: 0 };
  const signature = errorSignature(last);
  return { signature, repeats: recent.filter((line) => errorSignature(line) === signature).length };
}

/** 비교용 정규화(프로파일 중복, 지시 반복, 충돌 서명). */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/^[-*\s]+/, '').replace(/[\s\p{P}\p{S}]+/gu, '');
}
