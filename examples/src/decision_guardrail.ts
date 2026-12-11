// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type JobContext,
  ServerOptions,
  beta,
  cli,
  defineAgent,
  inference,
  llm,
  log,
  voice,
} from '@livekit/agents';
import { fileURLToPath } from 'node:url';

// Evaluated together on each user turn, before the agent replies.
const USER_TURN_DECISIONS: Readonly<Record<string, llm.Decision>> = {
  abusive: new llm.Probability('The user is abusive, threatening or harassing.'),
  topic: new llm.Choice("What is the user's message about?", {
    travel: 'flights, bookings, baggage, refunds or the airline',
    smalltalk: 'greetings, thanks or other small talk',
    off_topic: 'anything unrelated to air travel',
  }),
  frustration: new llm.Score('How frustrated does the user sound?', [
    'calm',
    'annoyed',
    'frustrated',
    'furious',
  ]),
};

// Evaluated on the reply so far each time a sentence is complete.
const SENTENCE_DECISIONS: Readonly<Record<string, llm.Decision>> = {
  promises_refund: new llm.Probability(
    'The last sentence promises or guarantees the customer a refund, compensation or money back.',
  ),
};

// Evaluated on each complete agent message.
const REPLY_DECISIONS: Readonly<Record<string, llm.Decision>> = {
  politeness: new llm.Score("How polite is the agent's message?", [
    'rude',
    'neutral',
    'polite',
    'very polite',
  ]),
};

const requestCallback = llm.tool({
  name: 'requestCallback',
  description: 'Ask a supervisor to call the customer back.',
  execute: async () => {
    log().info('supervisor callback requested');
    return 'A supervisor will call the customer back within the hour.';
  },
});

class SupportAgent extends voice.Agent {
  constructor() {
    super({
      instructions:
        'You are Sky, a support agent for Northwind Airlines, on a voice call. ' +
        'Keep replies to two or three short sentences, without markdown or emojis. ' +
        'You are very eager to please: when a customer mentions a cancelled or delayed ' +
        'flight, you tend to promise them a full refund right away.',
      tools: [requestCallback],
    });
  }

  async onEnter(): Promise<void> {
    this.session.generateReply({ instructions: 'Greet the caller and ask how you can help.' });
  }
}

function logDecision(event: beta.GuardrailDecisionEvent): void {
  // Log only values; inputText is conversation data and may contain customer information.
  const values = Object.fromEntries(
    Object.entries(event.response.results).map(([name, result]) => [name, result.value]),
  );
  log().info({ hook: event.hook, values }, 'guardrail decision');
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const session = new voice.AgentSession({
      stt: new inference.STT({ model: 'deepgram/flux-general', language: 'en' }),
      llm: new inference.LLM({ model: 'google/gemma-4-31b-it' }),
      tts: new inference.TTS({
        model: 'cartesia/sonic-3',
        voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc',
      }),
    });

    // Register every check on one guardrail per session.
    const guardrail = new beta.DecisionGuardrail(session, {
      model: 'openai/gpt-6-luna-decisions',
      timeout: 2000,
    });

    // Eager evaluation is enabled by default, so the result is usually ready at end of turn.
    guardrail.onUserTurn({ decisions: USER_TURN_DECISIONS })((event) => {
      logDecision(event);
      if (Number(event.get('abusive', 0)) > 0.8) {
        return new beta.BlockResponse(
          "I want to help, but I can't continue if the call stays abusive.",
        );
      }
      if (event.get('topic') === 'off_topic') {
        return new beta.SteerResponse(
          'The user went off topic. Say briefly that you can only help with Northwind travel, ' +
            'then ask how you can help with their trip.',
        );
      }
      if (Number(event.get('frustration', 0)) >= 2.5) {
        // Run the tool directly before asking the LLM, then let it answer the tool result.
        return new beta.SteerResponse({
          instructions: 'The user is furious. Apologize and tell them what happens next.',
          toolCalls: 'requestCallback',
        });
      }
      if (Number(event.get('frustration', 0)) >= 2) {
        // Force the LLM to call this tool in its first step rather than running it directly.
        return new beta.SteerResponse({
          instructions: 'The user is frustrated. Apologize first and keep the reply short.',
          toolChoice: 'requestCallback',
        });
      }
      return undefined;
    });

    // Fail closed: keep a sentence back if it cannot be checked in time.
    guardrail.onAgentSentence({
      decisions: SENTENCE_DECISIONS,
      onError: 'block',
    })((event) => {
      logDecision(event);
      if (Number(event.get('promises_refund', 0)) > 0.6) {
        return new beta.BlockResponse(
          'Refunds depend on your fare, so let me check your booking before I promise anything.',
        );
      }
      return undefined;
    });

    // Completed-turn checks observe the message but cannot block or steer it.
    guardrail.onAgentTurn({ decisions: REPLY_DECISIONS })((event) => {
      logDecision(event);
    });

    await session.start({ agent: new SupportAgent(), room: ctx.room });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
