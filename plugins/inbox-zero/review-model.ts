import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { defaultReviewModel, reviewModel, reviewModelRpc, type ReviewModel } from './review-model-contract.ts';

const storageKey = 'review-model';
const unavailable = 'Could not check the BB model catalog. Check the provider and try again.';
const notOffered = 'BB does not offer that model on this host. Choose a model from the catalog.';

export function registerReviewModel(bb: BbPluginApi) {
  function refuse(stage: string, message: string) {
    bb.log.warn('Inbox Zero review model ' + stage);
    return new experimental_PluginRpcRefusal({ code: 'invalid', message });
  }

  async function read(): Promise<ReviewModel> {
    try {
      const saved = await bb.storage.kv.get<unknown>(storageKey);
      return saved === undefined ? defaultReviewModel : reviewModel.parse(saved);
    } catch {
      throw refuse('read unavailable', 'Could not read the Inbox Zero review model. Try loading the setting again.');
    }
  }

  async function models(providerId: string) {
    try {
      const catalog = await bb.sdk.providers.models({ providerId, signal: AbortSignal.timeout(15_000) });
      if (!catalog.modelLoadError) return catalog;
    } catch {
      // Provider errors can contain account information. Report only the failing stage.
    }
    throw refuse('catalog unavailable', unavailable);
  }

  async function save(choice: ReviewModel): Promise<ReviewModel> {
    const catalog = await models(choice.providerId);
    if (![...catalog.models, ...catalog.selectedOnlyModels].some(row => row.id === choice.model)) {
      throw new experimental_PluginRpcRefusal({ code: 'invalid', message: notOffered });
    }
    try {
      await bb.storage.kv.set(storageKey, choice);
      return choice;
    } catch {
      throw refuse('save unconfirmed', 'Could not confirm the save. Reload the setting before trying again.');
    }
  }

  bb.rpc.register(reviewModelRpc, {
    reviewModelRead: (_, ctx) => {
      requireClient(ctx);
      return read();
    },
    reviewModelSave: (choice, ctx) => {
      requireClient(ctx);
      return save(choice);
    },
  });
  bb.agents.registerTool({
    name: 'inbox_zero_review_model',
    description: 'Read the model used for new Inbox Zero Review threads, list BB providers or their models, or save a model at the user’s request. Omit arguments to read. Pass listProviders: true to list providers, listModelsFor to list models for one provider, or choice to save exact IDs from the catalog.',
    parameters: z.strictObject({
      listProviders: z.literal(true).optional(),
      listModelsFor: reviewModel.shape.providerId.optional(),
      choice: reviewModel.optional(),
    }),
    async execute({ listProviders, listModelsFor, choice }) {
      try {
        if ([listProviders, listModelsFor, choice].filter(Boolean).length > 1) {
          return { isError: true, content: [{ type: 'text', text: 'Request one model settings operation at a time.' }] };
        }
        if (listProviders) {
          const providers = await bb.sdk.providers.list({ signal: AbortSignal.timeout(15_000) })
            .catch(() => { throw refuse('catalog unavailable', unavailable); });
          return JSON.stringify({ providers: providers.filter(row => row.available)
            .map(({ id, displayName }) => ({ id, displayName })) });
        }
        if (listModelsFor) {
          const catalog = await models(listModelsFor);
          return JSON.stringify({ models: catalog.models.map(({ id, displayName, defaultReasoningEffort, supportedReasoningEfforts, supportedServiceTiers }) =>
            ({ id, displayName, defaultReasoningEffort, supportedReasoningEfforts, supportedServiceTiers })) });
        }
        return JSON.stringify(choice ? await save(choice) : await read());
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof experimental_PluginRpcRefusal ? error.message : unavailable }] };
      }
    },
  });
  return read;
}

function requireClient({ experimental_caller }: { experimental_caller: { kind: string } }) {
  if (experimental_caller.kind !== 'client') {
    throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero Configuration or inbox_zero_review_model.' });
  }
}
