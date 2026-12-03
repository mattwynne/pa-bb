import { z } from 'zod';

export const commandSourceId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const field = z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f\x7f]+$/);
const description = z.string().trim().min(1).max(1200);
const status = z.enum(['todo', 'in_progress', 'done']);
const projectStatus = z.enum(['active', 'deferred', 'someday', 'done']);
const target = z.strictObject({ kind: z.enum(['area', 'project']), title: field });
const sourceIds = z.array(commandSourceId).min(1).max(100);
const base = z.strictObject({ sourceIds });
export const commandDraft = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('add_action'), target: target.optional(), text: field,
    context: z.enum(['decide', 'agenda']).optional(), person: field.optional() }),
  base.extend({ kind: z.literal('edit_action'), target: target.optional(), previous: field, text: field.optional(), status: status.optional() }),
  base.extend({ kind: z.literal('create_project'), title: field, area: field.optional(), status: z.enum(['active', 'someday']), action: field.optional() }),
  base.extend({ kind: z.literal('project_status'), project: field, status: projectStatus }),
  base.extend({ kind: z.literal('attach_email'), project: field }),
  base.extend({ kind: z.literal('create_event'), title: field, start: z.string().max(40).optional(),
    timeZone: field.optional(), duration: z.iso.duration().optional(), calendar: field.optional(),
    participants: z.array(z.strictObject({ email: z.email(), name: field.optional() })).max(30).optional() }),
  base.extend({ kind: z.literal('update_event'), title: field, originalDate: z.iso.date().optional(),
    start: z.string().max(40), timeZone: field.optional(), calendar: field.optional() }),
  base.extend({ kind: z.literal('update_reference'), note: field, heading: field, previous: description.optional(), text: description }),
]);
export type CommandDraft = z.infer<typeof commandDraft>;
export const providerCommand = z.discriminatedUnion('kind', [
  ...commandDraft.options,
  base.extend({ kind: z.literal('archive') }),
  base.extend({ kind: z.literal('create_contact'), name: field }),
  base.extend({ kind: z.literal('route_sender'), group: z.enum(['Paperwork', 'Feed']), createName: field.optional() }),
]);
export type ProviderCommand = z.infer<typeof providerCommand>;
const key = z.string().regex(/^[a-f0-9]{64}$/);
const original = z.object({ id: commandSourceId, subject: z.string(), receivedAt: z.string(), url: z.string() });
export const commandRef = z.strictObject({ emailId: commandSourceId, id: z.uuid().optional(), revision: z.number().int().positive().optional() })
  .refine(value => (value.id === undefined) === (value.revision === undefined));
export const commandChoice = z.strictObject({ key,
  target: z.strictObject({ kind: z.enum(['area', 'project']), source: z.string().max(1100), id: z.string().max(1024) }).optional(),
  calendarId: z.string().max(512).optional(),
  eventId: z.string().max(512).optional(),
  line: z.number().int().positive().optional(),
  start: z.string().max(40).optional(), timeZone: field.optional(), duration: z.iso.duration().optional(),
  context: field.optional(), name: field.optional(), notePath: z.string().max(1024).optional(),
});
export const commandSelection = z.strictObject({ ref: commandRef, choices: z.array(commandChoice).min(1).max(12) })
  .refine(value => new Set(value.choices.map(row => row.key)).size === value.choices.length);
const row = z.object({ label: z.string(), before: z.string().optional(), after: z.string().optional() });
export const commandDetails = z.object({ title: z.string(), fields: z.array(row), originals: z.array(original).min(1) });
export const commandCard = z.object({ key, details: commandDetails,
  kind: providerCommand.options[0].shape.kind.or(z.enum(['edit_action', 'create_project', 'project_status', 'attach_email',
    'create_event', 'update_event', 'update_reference', 'archive', 'create_contact', 'route_sender'])),
  state: z.enum(['ready', 'needs_input', 'unavailable', 'already_applied', 'awaiting_verification']),
  reason: z.string().optional(),
  inputs: z.array(z.enum(['target', 'calendarId', 'eventId', 'line', 'start', 'timeZone', 'duration', 'context', 'name', 'notePath'])).optional(),
  options: z.object({
    calendars: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    events: z.array(z.object({ id: z.string(), name: z.string(), calendarId: z.string() })).optional(),
    actions: z.array(z.object({ line: z.number(), text: z.string() })).optional(),
    contexts: z.array(z.string()).optional(),
    notes: z.array(z.string()).optional(),
    targets: z.array(commandChoice.shape.target.unwrap().extend({ title: z.string() })).optional(),
  }).optional(),
});
export const commandPreview = z.object({ selection: commandSelection, proof: key, commands: z.array(commandCard) });
export const commandReceipt = z.object({
  operationId: z.uuid(), details: commandDetails, state: z.enum(['confirmed', 'changed', 'failed', 'pending', 'uncertain', 'abandoned']),
  reason: z.string().optional(),
});
export const commandList = z.object({ commands: z.array(commandCard), receipts: z.array(commandReceipt) });
export const commandRpc = {
  reviewCommands: { input: commandRef, output: commandList },
  reviewCommandPreview: { input: commandSelection, output: commandPreview },
  reviewCommandApply: { input: z.strictObject({ selection: commandSelection, proof: key }), output: z.array(commandReceipt) },
  reviewCommandRecovery: { input: z.strictObject({ operationId: z.uuid(), action: z.enum(['check', 'close']), proof: key.optional() }),
    output: z.object({ receipt: commandReceipt, proof: key.optional() }) },
  reviewCommandOutstanding: { input: z.null(), output: z.array(commandReceipt) },
};
export const commandConfirmation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve'), preview: commandPreview }),
  z.object({ kind: z.literal('close'), receipt: commandReceipt }),
]);
