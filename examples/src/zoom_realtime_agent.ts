// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JobContext, ServerOptions, cli, defineAgent, llm, voice } from '@livekit/agents';
import * as zoom from '@livekit/agents-plugin-zoom';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const agent = new voice.Agent({
      // Zoom Voice Agent takes no per-reply instructions: put the greeting here.
      instructions:
        'You are a friendly support agent. Greet the caller when the call starts. ' +
        'Keep your responses short and concise.',
      tools: [
        llm.tool({
          name: 'get_order_status',
          description: 'Get the current status of an order.',
          parameters: z.object({
            order_id: z.string().describe('The order number'),
          }),
          execute: async ({ order_id }) => `Order ${order_id} has shipped.`,
        }),
      ],
    });

    // Zoom detects turns and handles barge-in itself: no VAD, STT or TTS needed.
    const session = new voice.AgentSession({
      llm: new zoom.realtime.RealtimeModel({ voice: 'jenna' }),
    });

    await session.start({ agent, room: ctx.room });
    session.generateReply();
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
