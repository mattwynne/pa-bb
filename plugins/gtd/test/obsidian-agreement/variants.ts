import type { z } from 'zod';

type Def = { type: string; shape?: Record<string, z.ZodType>; innerType?: z.ZodType; options?: z.ZodType[]; entries?: Record<string, unknown>;
  values?: unknown[] };
const def = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;
/** The schema inside any optional or nullable wrapping. */
function bare(schema: z.ZodType): z.ZodType {
  const d = def(schema);
  return d.type === 'optional' || d.type === 'nullable' ? bare(d.innerType!) : schema;
}
/** The values a field can take when it is a choice: an enum, a literal, or a union of them. */
function choices(schema: z.ZodType): unknown[] | undefined {
  const d = def(bare(schema));
  if (d.type === 'enum') return Object.values(d.entries!);
  if (d.type === 'literal') return d.values;
  if (d.type === 'union') {
    const each = d.options!.map(choices);
    return each.every(Boolean) ? each.flat() : undefined;
  }
  return undefined;
}
/** The object shapes an answer can take: each member of a union, inside any optional or nullable wrapping. */
function shapes(schema: z.ZodType): Record<string, z.ZodType>[] {
  const d = def(bare(schema));
  if (d.type === 'object') return [d.shape!];
  if (d.type === 'union') return d.options!.flatMap(shapes);
  return [];
}
const optional = (schema: z.ZodType) => def(schema).type === 'optional';

/**
 * The answers the Obsidian plugin's contract allows that differ from one it gave in a single choice: each other value
 * of each enum or literal field, and each optional field left out. Only those the contract accepts are kept.
 */
export function variants(contract: z.ZodType, answer: unknown) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return [];
  const found: { field: string; value: unknown; answer: Record<string, unknown> }[] = [];
  for (const shape of shapes(contract)) for (const [field, schema] of Object.entries(shape)) {
    for (const value of choices(schema) ?? []) found.push({ field, value, answer: { ...answer, [field]: value } });
    if (optional(schema) && field in answer) {
      const { [field]: _left, ...rest } = answer as Record<string, unknown>;
      found.push({ field, value: undefined, answer: rest });
    }
  }
  const seen = new Set<string>();
  return found.filter(variant => {
    const key = JSON.stringify(variant.answer);
    if (seen.has(key) || !contract.safeParse(variant.answer).success) return false;
    seen.add(key);
    return true;
  });
}
