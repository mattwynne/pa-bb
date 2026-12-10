import type { ExperimentalPluginRpcHandlersWithContext } from '@get-bb/plugin-sdk';
import type { rpcContract } from '../contract.ts';

/** GTD's RPC handlers; each module supplies those of its subject. */
export type Handlers = ExperimentalPluginRpcHandlersWithContext<typeof rpcContract>;
export const toolText = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value) });
