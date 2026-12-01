import { PhotosError } from './errors.ts';

const recordFields = {
  'social.grain.photo': ['record', 'record.photo', 'record.aspectRatio', 'record.aspectRatio.width',
    'record.aspectRatio.height', 'record.alt', 'record.createdAt'],
  'social.grain.photo.exif': ['record', 'record.photo', 'record.createdAt'],
  'social.grain.gallery': ['record', 'record.title', 'record.description', 'record.facets', 'record.location',
    'record.address', 'record.labels', 'record.createdAt'],
  'social.grain.gallery.item': ['record', 'record.gallery', 'record.item', 'record.position', 'record.createdAt'],
} as const;

const templateFields = ['collection', 'as', 'each', 'when', 'unless', 'whenItem',
  'space', 'space.type', 'space.at', 'rkey', 'update', ...Object.values(recordFields).flat()];

export const validationCodes = ['hud_lexicon', 'hud_template', 'InvalidRecord', 'InvalidRequest'] as const;
type ValidationCode = typeof validationCodes[number];

export function isValidationField(value: string) {
  if (Object.values(recordFields).some((fields: readonly string[]) => fields.includes(value))) return true;
  const match = /^writes(?:\[[0-7]\])?(?:\.(.*))?$/.exec(value);
  return Boolean(match && (!match[1] || templateFields.includes(match[1])));
}

export class GrainWriteValidationError extends PhotosError {
  readonly code: ValidationCode;
  readonly field?: string;

  constructor(code: ValidationCode, field?: string) {
    super('grain_validation');
    this.code = code;
    this.field = field;
  }
}

export function grainWriteValidation(line: string | undefined): GrainWriteValidationError | undefined {
  if (!line) return;
  // HUD's checked_record and compose refusals are plain MCP text. Keep
  // known paths and codes only, since the details can contain record data.
  const prefix = line.slice(0, 512);
  const lexicon = /^The record does not match (social\.grain\.[a-z.]+): (\S+)/.exec(prefix);
  if (lexicon && Object.hasOwn(recordFields, lexicon[1])) {
    const fields: readonly string[] = recordFields[lexicon[1] as keyof typeof recordFields];
    const field = fields.find(path => lexicon[2] === path);
    return new GrainWriteValidationError('hud_lexicon', field);
  }
  const template = /^(writes(?:\[[0-7]\])?)(?:\.([\w$.\[\]]+))?: /.exec(prefix);
  if (template) {
    const [, write, path] = template;
    const field = templateFields.find(part => path === part);
    return new GrainWriteValidationError('hud_template', field ? `${write}.${field}` : write);
  }
  const pds = /^Your PDS refused to create [1-9]\d? records: (InvalidRecord|InvalidRequest) \(400\)(?:$|, saying ")/.exec(prefix);
  if (pds) return new GrainWriteValidationError(pds[1] === 'InvalidRecord' ? 'InvalidRecord' : 'InvalidRequest');
}
