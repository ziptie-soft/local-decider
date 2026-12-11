import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { DEVICES } from './engines/descriptor.ts';
import {
  GENERIC_SWITCH_ERROR,
  ISOLATED_ENGINES,
  IsolatedRefusal,
  MODEL_ID,
  MODEL_ID_MAX,
  type McpModels,
} from './isolated-contract.ts';

function jsonText(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** The text an agent sees for a failed switch: a refusal's fixed message, else a generic one. */
export function switchErrorMessage(error: unknown): string {
  return error instanceof IsolatedRefusal ? error.message : GENERIC_SWITCH_ERROR;
}

/** The `models` and `select_model` tools of an isolated stdio session. */
export function registerModelTools(server: McpServer, models: McpModels): void {
  server.registerTool(
    'models',
    {
      title: 'List decision models',
      description:
        'List the local decision models this isolated session may load (installed, verified and ' +
        'within its memory estimate) and the active one. Only this session is affected by ' +
        'select_model.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return jsonText(await models.list());
      } catch {
        throw new Error('could not list the models');
      }
    },
  );
  server.registerTool(
    'select_model',
    {
      title: 'Switch the decision model',
      description:
        "Switch this session's decision model to one listed by the models tool. The model loads " +
        'on the next decision. Decisions already running finish on the old model; decisions that ' +
        'arrive during the switch may fail open. One switch at a time, at most one every 5 ' +
        'seconds. Other sessions and the shared gateway are not affected.',
      inputSchema: {
        engine: z.enum(ISOLATED_ENGINES),
        model: z.string().min(1).max(MODEL_ID_MAX).regex(MODEL_ID),
        device: z.enum(DEVICES).optional().describe('strands-decider only; default auto'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ engine, model, device }, extra) => {
      try {
        const result = await models.select(
          { engine, model, ...(device === undefined ? {} : { device }) },
          extra.signal,
        );
        return jsonText(result);
      } catch (error) {
        // No cause: the backend error may name private paths and must not leave the process.
        // oxlint-disable-next-line eslint/preserve-caught-error
        throw new Error(switchErrorMessage(error));
      }
    },
  );
}
