// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JobContext, ServerOptions, cli, defineAgent, llm, log, voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const logger = log().child({ example: 'duplex-agent' });

const getWeather = llm.tool({
  name: 'getWeather',
  description: 'Look up the current weather for a city.',
  parameters: z.object({
    location: z.string().describe('The city to get the weather for'),
  }),
  execute: async ({ location }) => {
    logger.info({ 'lk.pii.location': location }, 'getWeather called');
    return `It is 17 degrees Celsius and raining in ${location}, with wind at 20 km/h.`;
  },
});

class MyAgent extends voice.Agent {
  constructor() {
    super({
      instructions:
        'You are a friendly voice assistant. Greet the user briefly as soon as the conversation starts. Keep your responses short and conversational.',
      tools: [getWeather],
    });
  }
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const session = new voice.AgentSession({
      llm: new google.realtime.GeminiLiveDuplexModel(),
    });

    await session.start({ agent: new MyAgent(), room: ctx.room });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
