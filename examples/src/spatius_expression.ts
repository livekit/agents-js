// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Agent, AgentSession, ServerOptions, cli, defineAgent, inference } from '@livekit/agents';
import * as spatius from '@livekit/agents-plugin-spatius';
import { fileURLToPath } from 'node:url';

// Set SPATIUS_APP_ID, SPATIUS_API_KEY and SPATIUS_AVATAR_ID for a Spectrum avatar.
// Join the LiveKit room with a client that renders Spatius motion tracks.
export default defineAgent({
  prewarm: async () => spatius.prewarm({ model: 'spectrum' }),
  entry: async (ctx) => {
    await ctx.connect();
    const session = new AgentSession({
      stt: new inference.STT({ model: 'deepgram/flux-general', language: 'en' }),
      llm: new inference.LLM({ model: 'google/gemini-2.5-flash' }),
      tts: new inference.TTS({
        model: 'cartesia/sonic-3',
        voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc',
      }),
    });
    const avatar = new spatius.AvatarSession({ model: 'spectrum' });
    await avatar.start(session, ctx.room);
    const agent = Agent.create({
      instructions: 'You are a hotel concierge. Give guests short, practical answers.',
      tools: [avatar.expressionTool()],
    });
    await session.start({ agent, room: ctx.room });
    session.generateReply({ instructions: 'Welcome the guest and ask how you can help.' });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
