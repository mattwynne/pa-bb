import { isDeepStrictEqual } from 'node:util';

export function mcpJsonValues(result: { structuredContent?: unknown; content?: unknown }, textLimit: number): unknown[] {
  const values: unknown[] = [];
  if (result.structuredContent !== undefined) values.push(result.structuredContent);
  if (Array.isArray(result.content)) for (const part of result.content) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.length <= textLimit) {
      try { values.push(JSON.parse(part.text)); } catch { /* Provider notices do not establish a result. */ }
    }
  }
  return values;
}

export function mcpValuesAgree(values: unknown[]): boolean {
  return values.length > 0 && values.every(value => isDeepStrictEqual(value, values[0]));
}
