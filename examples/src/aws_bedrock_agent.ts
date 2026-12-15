// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type JobContext,
  ServerOptions,
  cli,
  defineAgent,
  inference,
  llm,
  voice,
} from '@livekit/agents';
import * as aws from '@livekit/agents-plugin-aws';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Credentials come from the AWS SDK default chain, e.g. AWS_ACCESS_KEY_ID and
// AWS_SECRET_ACCESS_KEY, or an AWS_PROFILE. The region defaults to AWS_REGION.
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const getWeather = llm.tool({
      description: 'Get the current weather for a city.',
      parameters: z.object({ city: z.string().describe('The city to look up') }),
      execute: async ({ city }) => `It is sunny and 22 degrees Celsius in ${city}.`,
    });

    const session = new voice.AgentSession({
      stt: new inference.STT({ model: 'deepgram/nova-3', language: 'en' }),
      llm: new aws.LLM({ model: 'global.amazon.nova-2-lite-v1:0', temperature: 0.7 }),
      tts: new inference.TTS({
        model: 'cartesia/sonic-3',
        voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc',
      }),
    });

    await session.start({
      agent: new voice.Agent({
        instructions:
          'You are a helpful voice AI assistant. Keep your answers short and conversational.',
        tools: { getWeather },
      }),
      room: ctx.room,
    });

    session.generateReply({ instructions: 'Greet the user and offer your help.' });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
