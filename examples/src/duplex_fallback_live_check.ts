// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
// POC check for llm.RealtimeModelFallbackAdapter with real GPT-Live models (LiveKit Inference).
// Every SWAP_AFTER_MS it injects a fatal error into the live model, so the adapter switches.
// Talk to it, then ask what it remembers after each switch.
//
// Run: node --env-file=examples/.env examples/src/duplex_fallback_live_check.ts dev
import {
  type JobContext,
  ServerOptions,
  cli,
  defineAgent,
  inference,
  llm,
  log,
  voice,
} from '@livekit/agents';
import { fileURLToPath } from 'node:url';

const SWAP_AFTER_MS = 60_000;
const MAX_SWAPS = 2;
// A/B: NO_FALLBACK=1 runs plain GPT-Live with no adapter and no injected outages (audio baseline)
// eslint-disable-next-line turbo/no-undeclared-env-vars
const NO_FALLBACK = process.env.NO_FALLBACK === '1';
// eslint-disable-next-line turbo/no-undeclared-env-vars
const AGENT_NAME = process.env.AGENT_NAME ?? 'duplex-fallback-test';

class Assistant extends voice.Agent {
  constructor() {
    super({
      instructions:
        'You are a friendly voice assistant. Keep replies short. Remember details the user tells ' +
        'you, such as their name, and use them when asked.',
    });
  }
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const logger = log();
    const primary = new inference.DuplexModel({ model: 'openai/gpt-live-1' });
    const backup = new inference.DuplexModel({ model: 'openai/gpt-live-1' });
    const adapter = new llm.RealtimeModelFallbackAdapter({ models: [primary, backup] });
    const label = (m: llm.RealtimeModel) => (m === adapter.models[0] ? 'PRIMARY' : 'BACKUP');

    adapter.on('realtime_availability_changed', (ev) =>
      logger.warn(`[fallback] ${label(ev.realtimeModel)} available=${ev.available}`),
    );

    const session = new voice.AgentSession({ llm: NO_FALLBACK ? primary : adapter });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (item.type === 'message') {
        logger.info(
          `[chat] ${item.role} (on ${label(adapter._activeInstance)}): ${item.textContent}`,
        );
      }
    });
    session.on(voice.AgentSessionEventTypes.Error, (ev) =>
      logger.warn(`[fallback] session error event: ${String(ev.error)}`),
    );
    session.on(voice.AgentSessionEventTypes.Close, (ev) =>
      logger.warn(`[fallback] session closed: ${ev.reason}`),
    );

    const agent = new Assistant();
    await session.start({ agent, room: ctx.room });
    logger.info(`[fallback] started on ${NO_FALLBACK ? 'PLAIN (no adapter)' : 'PRIMARY'}`);
    if (NO_FALLBACK) return;

    let swaps = 0;
    const timer = setInterval(() => {
      if (swaps >= MAX_SWAPS) {
        clearInterval(timer);
        return;
      }
      swaps++;
      const rt = (
        agent as unknown as { getActivityOrThrow(): { realtimeLLMSession: unknown } }
      ).getActivityOrThrow().realtimeLLMSession as {
        _active: llm.RealtimeSession;
        _swapTask?: { result: Promise<void> };
      };
      const from = label(adapter._activeInstance);
      const before = agent.duplexSession;
      logger.warn(`[fallback] injecting fatal error #${swaps} into ${from}`);
      const started = Date.now();
      rt._active.emit('error', {
        type: 'realtime_model_error',
        timestamp: Date.now(),
        label: 'injected',
        error: new Error('injected outage for POC'),
        recoverable: false,
      } satisfies llm.RealtimeModelError);
      void rt._swapTask?.result.then(() => {
        logger.warn(
          `[fallback] swap #${swaps} done in ${Date.now() - started} ms: ` +
            `${from} -> ${label(adapter._activeInstance)}; ` +
            `duplexSession changed=${agent.duplexSession !== before}`,
        );
      });
    }, SWAP_AFTER_MS);
    ctx.addShutdownCallback(async () => clearInterval(timer));
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: AGENT_NAME }));
