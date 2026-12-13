import { z } from 'zod';
import { toDollars, toMilliunits } from 'ynab-mcp-server/dist/tools/money.js';
import { define, Failure, segment } from './local-tool.ts';

const readBack = 'Read the category back with ynab_list_categories before retrying.';
const input = z.strictObject({
  planId: z.guid().describe('The exact plan ID from ynab_list_plans.'),
  categoryId: z.guid().describe('The exact category ID from ynab_list_categories.'),
  amount: z.number().positive().describe('The new target amount in plan currency, with up to three decimal places.'),
});

const category = z.object({
  id: z.string(),
  name: z.string(),
  deleted: z.boolean(),
  goal_type: z.string().nullable().optional(),
  goal_target: z.number().int().nonnegative().nullable().optional(),
});

export const updateTargetAmount = define({
  name: 'ynab_update_category_target_amount',
  title: 'Update Category Target Amount',
  stage: 'target_update',
  readBack,
  description: `Changes the amount of an existing category target. Use only at the user’s explicit request because this changes the user’s YNAB plan. Monthly assignments and scheduled transactions are separate. Use YNAB to edit pay-off-by-date or other Target Balance by Date targets. If the result is uncertain, read the category back with ynab_list_categories instead of retrying.`,
  input,
  annotations: { destructiveHint: false, idempotentHint: true },
  async execute({ planId, categoryId, amount }, request) {
    const milliunits = toMilliunits(amount);
    if (!Number.isSafeInteger(milliunits) || milliunits <= 0 || toDollars(milliunits, 3) !== amount) {
      throw new Failure('invalid_arguments', 'Give a positive amount representable in YNAB milliunits with up to three decimal places. No change was made.');
    }

    const path = `/plans/${segment(planId)}/categories/${segment(categoryId)}`;
    const current = category.safeParse((await request('GET', path)).category);
    if (!current.success || current.data.id !== categoryId || current.data.deleted) {
      throw new Failure('unexpected_category', 'YNAB did not return the requested active category. No change was made.');
    }

    const previous = current.data.goal_target;
    if (!current.data.goal_type || previous == null) {
      throw new Failure('no_existing_target', 'This category has no existing target. No change was made.');
    }
    // For credit-card payoff targets, an amount without a date can switch the target to monthly funding.
    if (current.data.goal_type === 'TBD') {
      throw new Failure('unsupported_target_type', 'Edit Target Balance by Date amounts in YNAB. No change was made.');
    }

    const result = {
      success: true,
      category: { id: categoryId, name: current.data.name, goal_target: amount },
      previous_goal_target: toDollars(previous, 3),
    };
    if (previous === milliunits) return { ...result, changed: false };

    const updated = category.safeParse((await request('PATCH', path, { category: { goal_target: milliunits } })).category);
    if (!updated.success || updated.data.id !== categoryId || updated.data.deleted ||
        updated.data.goal_target !== milliunits || updated.data.goal_type !== current.data.goal_type) {
      throw new Failure('write_unconfirmed', `YNAB did not confirm the target amount and type. ${readBack}`);
    }
    return { ...result, changed: true, category: { ...result.category, name: updated.data.name } };
  },
});
