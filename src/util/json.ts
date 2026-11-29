/** 실패하면 undefined. 예외를 던지지 않는다. */
export function safeParse(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** 버퍼를 완성된 줄과 아직 끝나지 않은 나머지로 나눈다. */
export function splitNdjson(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts.map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() !== ''), rest };
}

/** 본문에서 첫 '{'부터 마지막 '}'까지를 잘라 파싱한다(코드 펜스·설명이 섞여도 된다). */
export function extractJsonObject(text: string): unknown | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  const parsed = safeParse(text.slice(start, end + 1));
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
