// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ServerOptions, cli, defineAgent, inference, log, voice } from '@livekit/agents';
import * as krisp from '@livekit/agents-plugin-krisp';
import { fileURLToPath } from 'node:url';

const logger = log();

class KrispAgent extends voice.Agent {
  constructor() {
    super({
      instructions:
        'You are a helpful voice assistant. When asked, tell long stories so the user can try ' +
        'interrupting you. Do not use emojis or special characters.',
    });
  }

  async onEnter(): Promise<void> {
    this.session.generateReply();
  }
}

export default defineAgent({
  entry: async (ctx) => {
    const session = new voice.AgentSession({
      vad: new inference.VAD(),
      stt: new inference.STT({ model: 'deepgram/nova-3', language: 'en' }),
      llm: new inference.LLM({ model: 'openai/gpt-4.1-mini' }),
      tts: new inference.TTS({
        model: 'cartesia/sonic-3',
        voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc',
      }),
      turnHandling: {
        turnDetection: new krisp.TurnDetector(),
        // Keep the turn open briefly after TT says "done" so a short pause does not split it.
        endpointing: { minDelay: 500 },
        // This catches unrecognized interruptions sooner without treating "yeah" as one.
        interruption: { mode: new krisp.InterruptionDetector({ threshold: 0.35 }) },
      },
    });

    session.on(voice.AgentSessionEventTypes.OverlappingSpeech, (event) => {
      const verdict = event.agentEnded
        ? 'agent ended (no verdict)'
        : event.isInterruption
          ? 'INTERRUPTION'
          : 'backchannel';
      logger.info(
        {
          verdict,
          probability: event.probability,
          detectionDelay: event.detectionDelayInS * 1000,
        },
        'Krisp interruption prediction',
      );
    });

    await session.start({ agent: new KrispAgent(), room: ctx.room });
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: 'krisp-tt-ip-example',
  }),
);
