// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { APIConnectionError } from '../_exceptions.js';
import { ChatContext, ChatMessage, ToolError, tool } from '../llm/index.js';
import { initializeLogger } from '../log.js';
import { FakeSTT } from '../stt/testing/fake_stt.js';
import { ChunkedStream, SynthesizeStream, TTS } from '../tts/index.js';
import type { APIConnectOptions } from '../types.js';
import { Future, Task } from '../utils.js';
import { VAD, VADStream } from '../vad.js';
import { Agent, AgentTask, _setActivityTaskInfo, speechHandleStorage } from './agent.js';
import { AgentActivity, agentActivityStorage } from './agent_activity.js';
import { AgentSession } from './agent_session.js';
import { performTTSInference } from './generation.js';
import { FakeLLM } from './testing/fake_llm.js';
import { defaultEndpointingOptions } from './turn_config/endpointing.js';
import { defaultInterruptionOptions } from './turn_config/interruption.js';

vi.mock('ofetch', () => ({ ofetch: vi.fn() }));

initializeLogger({ pretty: false, level: 'error' });

async function collectReadableStream<T>(stream: ReadableStream<T>): Promise<T[]> {
  const chunks: T[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

async function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(timeout)), timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TimeoutError extends Error {
  constructor(timeout: number) {
    super(`timed out after ${timeout}ms`);
  }
}

class FakeVAD extends VAD {
  label = 'fake-vad';

  constructor() {
    super({ updateInterval: 100 });
  }

  stream(): VADStream {
    return new (class extends VADStream {})(this);
  }
}

class NonStreamingSTT extends FakeSTT {
  closeCount = 0;

  constructor() {
    super({ capabilities: { streaming: false, interimResults: false } });
  }

  override async close(): Promise<void> {
    this.closeCount++;
  }
}

class NonStreamingTTS extends TTS {
  label = 'non-streaming-tts';
  closeCount = 0;
  synthesisStarted = new Future();

  constructor(readonly mode: 'success' | 'failure' | 'blocked' = 'success') {
    super(24_000, 1, { streaming: false });
  }

  synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    const { mode, synthesisStarted, sampleRate } = this;
    return new (class extends ChunkedStream {
      label = 'test.ChunkedStream';

      protected async run(): Promise<void> {
        synthesisStarted.resolve();
        if (mode === 'blocked') {
          if (!this.abortSignal.aborted) {
            await new Promise<void>((resolve) =>
              this.abortSignal.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          return;
        }
        if (mode === 'failure') {
          throw new APIConnectionError({ message: 'probe failure' });
        }
        this.queue.put({
          requestId: 'test-request',
          segmentId: 'test-segment',
          frame: new AudioFrame(new Int16Array(240), sampleRate, 1, 240),
          final: true,
        });
      }
    })(text, this, connOptions, abortSignal);
  }

  stream(): SynthesizeStream {
    throw new Error('non-streaming test TTS');
  }

  override async close(): Promise<void> {
    this.closeCount++;
  }
}

async function closeWithTimeout(session: AgentSession): Promise<void> {
  try {
    await withTimeout(session.close(), 30_000);
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
  }
}

describe('Agent', () => {
  it('should create agent with basic instructions', () => {
    const instructions = 'You are a helpful assistant';
    const agent = new Agent({ instructions });

    expect(agent).toBeDefined();
    expect(agent.instructions).toBe(instructions);
  });

  it('should create agent with instructions and tools', () => {
    const instructions = 'You are a helpful assistant with tools';

    // Create mock tools using the tool function
    const mockTool1 = tool({
      name: 'getTool1',
      description: 'First test tool',
      parameters: z.object({}),
      execute: async () => 'tool1 result',
    });

    const mockTool2 = tool({
      name: 'getTool2',
      description: 'Second test tool',
      parameters: z.object({
        input: z.string().describe('Input parameter'),
      }),
      execute: async ({ input }) => `tool2: ${input}`,
    });

    const agent = new Agent({
      instructions,
      tools: [mockTool1, mockTool2],
    });

    expect(agent).toBeDefined();
    expect(agent.instructions).toBe(instructions);

    // Assert tools are set correctly
    const agentTools = agent.toolCtx.functionTools;
    expect(Object.keys(agentTools)).toHaveLength(2);
    expect(agentTools).toHaveProperty('getTool1');
    expect(agentTools).toHaveProperty('getTool2');

    // Verify tool properties with proper checks
    expect(agentTools.getTool1?.description).toBe('First test tool');
    expect(agentTools.getTool2?.description).toBe('Second test tool');
  });

  it('toolCtx returns a defensive copy that exposes the same tools', () => {
    const instructions = 'You are a helpful assistant';
    const mockTool = tool({
      name: 'testTool',
      description: 'Test tool',
      parameters: z.object({}),
      execute: async () => 'result',
    });

    const agent = new Agent({ instructions, tools: [mockTool] });

    // Each call returns a fresh ToolContext so external mutation can't escape into the agent's
    // internal state.
    expect(agent.toolCtx).not.toBe(agent.toolCtx);
    expect(agent.toolCtx.getFunctionTool('testTool')).toBe(mockTool);
  });

  describe('create', () => {
    it('preserves constructor options and base Agent default id', () => {
      const mockTool = tool({
        name: 'testTool',
        description: 'Test tool',
        parameters: z.object({}),
        execute: async () => 'result',
      });

      const agent = Agent.create({
        instructions: 'factory instructions',
        tools: [mockTool],
      });

      expect(agent).toBeInstanceOf(Agent);
      expect(agent.instructions).toBe('factory instructions');
      expect(agent.id).toBe('default_agent');
      expect(agent.toolCtx.getFunctionTool('testTool')).toBe(mockTool);
    });

    it('passes AgentContext to lifecycle hooks', async () => {
      const calls: string[] = [];
      const chatCtx = ChatContext.empty();
      const newMessage = ChatMessage.create({ role: 'user', content: ['hello'] });
      const agent = Agent.create({
        id: 'factory_agent',
        instructions: 'factory instructions',
        minConsecutiveSpeechDelay: 12,
        onEnter: (ctx) => {
          expect(ctx.agent).toBe(agent);
          expect(ctx.id).toBe(agent.id);
          expect(ctx.instructions).toBe(agent.instructions);
          expect(ctx.toolCtx.functionTools).toEqual(agent.toolCtx.functionTools);
          expect(ctx.chatCtx.items).toEqual(agent.chatCtx.items);
          expect(ctx.minConsecutiveSpeechDelay).toBe(agent.minConsecutiveSpeechDelay);
          calls.push('enter');
        },
        onExit: async (ctx) => {
          expect(ctx.agent).toBe(agent);
          calls.push('exit');
        },
        onUserTurnCompleted: (ctx, receivedChatCtx, receivedMessage) => {
          expect(ctx.agent).toBe(agent);
          expect(receivedChatCtx).toBe(chatCtx);
          expect(receivedMessage).toBe(newMessage);
          calls.push('turn');
        },
      });

      await agent.onEnter();
      await agent.onExit();
      await agent.onUserTurnCompleted(chatCtx, newMessage);

      expect(calls).toEqual(['enter', 'exit', 'turn']);
    });

    it('adapts stream node hooks between ReadableStream and AsyncIterable', async () => {
      const audioFrame = 'audio' as unknown as AudioFrame;
      const agent = Agent.create({
        instructions: 'factory instructions',
        async sttNode(ctx, audio) {
          async function* stream() {
            expect(ctx.agent).toBe(agent);
            const frames: AudioFrame[] = [];
            for await (const frame of audio) {
              frames.push(frame);
            }
            expect(frames).toEqual([audioFrame]);
            yield 'transcript';
          }

          return stream();
        },
      });
      const audio = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(audioFrame);
          controller.close();
        },
      });

      const result = await agent.sttNode(audio, {});

      expect(result).not.toBeNull();
      await expect(collectReadableStream(result!)).resolves.toEqual(['transcript']);
    });

    it('supports async generator stream node hooks', async () => {
      const audioFrame = 'audio' as unknown as AudioFrame;
      const outputFrame = 'output-audio' as unknown as AudioFrame;
      const agent = Agent.create({
        instructions: 'factory instructions',
        async *sttNode(ctx, audio) {
          expect(ctx.agent).toBe(agent);
          const frames: AudioFrame[] = [];
          for await (const frame of audio) {
            frames.push(frame);
          }
          expect(frames).toEqual([audioFrame]);
          yield 'transcript';
        },
        async *llmNode(ctx, chatCtx, toolCtx) {
          expect(ctx.agent).toBe(agent);
          expect(chatCtx).toBeInstanceOf(ChatContext);
          expect(toolCtx.equals(agent.toolCtx)).toBe(true);
          yield 'llm-output';
        },
        async *ttsNode(ctx, text) {
          expect(ctx.agent).toBe(agent);
          const chunks: string[] = [];
          for await (const chunk of text) {
            chunks.push(chunk);
          }
          expect(chunks).toEqual(['hello']);
          yield outputFrame;
        },
        async *realtimeAudioOutputNode(ctx, audio) {
          expect(ctx.agent).toBe(agent);
          const frames: AudioFrame[] = [];
          for await (const frame of audio) {
            frames.push(frame);
          }
          expect(frames).toEqual([audioFrame]);
          yield outputFrame;
        },
      });
      const audio = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(audioFrame);
          controller.close();
        },
      });
      const text = new ReadableStream<string>({
        start(controller) {
          controller.enqueue('hello');
          controller.close();
        },
      });

      const sttResult = await agent.sttNode(audio, {});
      const llmResult = await agent.llmNode(ChatContext.empty(), agent.toolCtx, {});
      const ttsResult = await agent.ttsNode(text, {});
      const realtimeResult = await agent.realtimeAudioOutputNode(
        new ReadableStream<AudioFrame>({
          start(controller) {
            controller.enqueue(audioFrame);
            controller.close();
          },
        }),
        {},
      );

      expect(sttResult).not.toBeNull();
      expect(llmResult).not.toBeNull();
      expect(ttsResult).not.toBeNull();
      expect(realtimeResult).not.toBeNull();
      await expect(collectReadableStream(sttResult!)).resolves.toEqual(['transcript']);
      await expect(collectReadableStream(llmResult!)).resolves.toEqual(['llm-output']);
      await expect(collectReadableStream(ttsResult!)).resolves.toEqual([outputFrame]);
      await expect(collectReadableStream(realtimeResult!)).resolves.toEqual([outputFrame]);
    });

    it('supports stream node hooks that return async iterables', async () => {
      function asyncIterableOf<T>(...items: T[]): AsyncIterable<T> {
        return {
          async *[Symbol.asyncIterator]() {
            for (const item of items) {
              yield item;
            }
          },
        };
      }

      const audioFrame = 'audio' as unknown as AudioFrame;
      const outputFrame = 'output-audio' as unknown as AudioFrame;
      const agent = Agent.create({
        instructions: 'factory instructions',
        sttNode(ctx) {
          expect(ctx.agent).toBe(agent);
          return asyncIterableOf('transcript');
        },
        llmNode(ctx) {
          expect(ctx.agent).toBe(agent);
          return asyncIterableOf('llm-output');
        },
        ttsNode(ctx) {
          expect(ctx.agent).toBe(agent);
          return asyncIterableOf(outputFrame);
        },
        realtimeAudioOutputNode(ctx) {
          expect(ctx.agent).toBe(agent);
          return asyncIterableOf(outputFrame);
        },
      });

      const sttResult = await agent.sttNode(
        new ReadableStream<AudioFrame>({
          start(controller) {
            controller.enqueue(audioFrame);
            controller.close();
          },
        }),
        {},
      );
      const llmResult = await agent.llmNode(ChatContext.empty(), agent.toolCtx, {});
      const ttsResult = await agent.ttsNode(
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue('hello');
            controller.close();
          },
        }),
        {},
      );
      const realtimeResult = await agent.realtimeAudioOutputNode(
        new ReadableStream<AudioFrame>({
          start(controller) {
            controller.enqueue(audioFrame);
            controller.close();
          },
        }),
        {},
      );

      expect(sttResult).not.toBeNull();
      expect(llmResult).not.toBeNull();
      expect(ttsResult).not.toBeNull();
      expect(realtimeResult).not.toBeNull();
      await expect(collectReadableStream(sttResult!)).resolves.toEqual(['transcript']);
      await expect(collectReadableStream(llmResult!)).resolves.toEqual(['llm-output']);
      await expect(collectReadableStream(ttsResult!)).resolves.toEqual([outputFrame]);
      await expect(collectReadableStream(realtimeResult!)).resolves.toEqual([outputFrame]);
    });

    it('falls back to existing defaults for missing hooks', async () => {
      const audioFrame = 'audio' as unknown as AudioFrame;
      const audio = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(audioFrame);
          controller.close();
        },
      });
      const agent = Agent.create({ instructions: 'factory instructions' });

      const result = await agent.realtimeAudioOutputNode(audio, {});

      expect(result).toBe(audio);
    });
  });

  describe('AsyncIterable pipeline node inputs', () => {
    it('accepts a plain AsyncIterable into Agent.create stream hooks without getReader crash', async () => {
      const outputFrame = 'output-audio' as unknown as AudioFrame;
      const agent = Agent.create({
        instructions: 'factory instructions',
        async *ttsNode(ctx, text) {
          expect(ctx.agent).toBe(agent);
          const chunks: string[] = [];
          for await (const chunk of text) {
            chunks.push(chunk);
          }
          expect(chunks).toEqual(['hello']);
          yield outputFrame;
        },
      });

      async function* textInput() {
        yield 'hello';
      }

      // Before the fix the AgentV2 hook adapter called readStream(text).getReader()
      // unconditionally, crashing with "getReader is not a function" on a plain iterable.
      const result = await agent.ttsNode(textInput(), {});

      expect(result).not.toBeNull();
      await expect(collectReadableStream(result!)).resolves.toEqual([outputFrame]);
    });

    it('forwards transformed output through an Agent.create transcriptionNode hook', async () => {
      const agent = Agent.create({
        instructions: 'factory instructions',
        async *transcriptionNode(ctx, text) {
          expect(ctx.agent).toBe(agent);
          for await (const chunk of text) {
            yield `${chunk}!`;
          }
        },
      });

      async function* textInput() {
        yield 'hello';
        yield 'world';
      }

      // Before transcriptionNode was wired as an Agent.create hook the override didn't exist,
      // so the base default returned the input unchanged instead of the transformed output.
      const result = await agent.transcriptionNode(textInput(), {});

      expect(result).not.toBeNull();
      await expect(collectReadableStream(result!)).resolves.toEqual(['hello!', 'world!']);
    });

    it('accepts a plain AsyncIterable into Agent.default.ttsNode', async () => {
      const frame = 'frame' as unknown as AudioFrame;
      const agent = new Agent({ instructions: 'default instructions' });

      let capturedInput: unknown;
      const ttsStream = {
        startTimeOffset: 0,
        updateInputStream(input: unknown) {
          capturedInput = input;
        },
        close() {},
        async *[Symbol.asyncIterator]() {
          yield { frame, timedTranscripts: [] };
          yield SynthesizeStream.END_OF_STREAM;
        },
      };

      (agent as any)._agentActivity = {
        tts: {
          capabilities: { streaming: true },
          stream: () => ttsStream,
          close: async () => {},
          _setExpressive: () => {},
        },
        agentSession: { connOptions: { ttsConnOptions: {} } },
        _resolveExpressiveOptions: () => undefined,
      };

      async function* textInput() {
        yield 'hello';
      }

      const result = await Agent.default.ttsNode(agent, textInput(), {});

      expect(result).not.toBeNull();
      // The default must normalize the AsyncIterable into a real ReadableStream before
      // handing it to the TTS stream (the stream calls .cancel() during cleanup).
      expect(capturedInput).toBeInstanceOf(ReadableStream);
      await expect(collectReadableStream(result!)).resolves.toEqual([frame]);
    });
  });

  describe('temporary speech stream adapters', () => {
    it('closes the STT adapter when the session closes', async () => {
      const stt = new NonStreamingSTT();
      const baseline = stt.listenerCount('metrics_collected');
      const agent = new Agent({
        instructions: 'test',
        llm: new FakeLLM(),
        stt,
        vad: new FakeVAD(),
      });
      const session = new AgentSession({ vad: null, turnHandling: { turnDetection: null } });

      await session.start({ agent });
      try {
        expect(stt.listenerCount('metrics_collected')).toBeGreaterThan(baseline);
      } finally {
        await withTimeout(session.close(), 1_000);
      }
      expect(stt.listenerCount('metrics_collected')).toBe(baseline);
      expect(stt.closeCount).toBe(0);
    });

    it.each([false, true])(
      'closes TTS inference outputs after provider failure (audio canceled: %s)',
      async (cancelAudio) => {
        const tts = new NonStreamingTTS('failure');
        const agent = new Agent({ instructions: 'test', llm: new FakeLLM(), tts });
        const session = new AgentSession({
          vad: null,
          turnHandling: { turnDetection: null },
          connOptions: { ttsConnOptions: { maxRetry: 0, timeoutMs: 1_000 } },
        });
        await session.start({ agent });
        const input = new ReadableStream<string>({
          start(controller) {
            controller.enqueue('Hello world, this is a complete sentence.');
            controller.close();
          },
        });
        const [task, data] = performTTSInference(
          (text, settings) => Agent.default.ttsNode(agent, text, settings),
          input,
          {},
          new AbortController(),
        );
        const audioReader = data.audioStream.getReader();
        const timedTextStream = await data.timedTextsFut.await;
        const timedTextReader = timedTextStream?.getReader();

        try {
          expect(timedTextReader).toBeDefined();
          if (cancelAudio) await audioReader.cancel();

          await expect(task.result).rejects.toThrow('probe failure');
          expect(data.error).toBeInstanceOf(APIConnectionError);
          await expect(task.result).rejects.toBe(data.error);
          await withTimeout(Promise.all([audioReader.closed, timedTextReader!.closed]), 1_000);
        } finally {
          await Promise.allSettled([audioReader.cancel(), timedTextReader?.cancel()]);
          await withTimeout(session.close(), 1_000);
        }
      },
    );

    it.each(['success', 'failure', 'blocked'] as const)(
      'closes the TTS adapter after %s',
      async (mode) => {
        const tts = new NonStreamingTTS(mode);
        const agent = new Agent({ instructions: 'test', llm: new FakeLLM(), tts });
        const session = new AgentSession({
          vad: null,
          turnHandling: { turnDetection: null },
          connOptions: { ttsConnOptions: { maxRetry: 0, timeoutMs: 120_000 } },
        });
        await session.start({ agent });
        const onMetrics = vi.fn();
        tts.on('metrics_collected', onMetrics);
        const baseline = tts.listenerCount('metrics_collected');
        const errorBaseline = tts.listenerCount('error');

        try {
          for (let turn = 0; turn < (mode === 'success' ? 3 : 1); turn++) {
            const input = new ReadableStream<string>({
              start(controller) {
                controller.enqueue('Hello world, this is a complete sentence.');
                controller.close();
              },
            });
            const output = await Agent.default.ttsNode(agent, input, {});
            expect(output).not.toBeNull();

            if (mode === 'success') {
              expect(await collectReadableStream(output!)).toHaveLength(1);
            } else if (mode === 'failure') {
              await expect(collectReadableStream(output!)).rejects.toThrow('probe failure');
            } else {
              await withTimeout(tts.synthesisStarted.await, 1_000);
              await output!.cancel();
            }

            expect(tts.listenerCount('metrics_collected')).toBe(baseline);
            expect(tts.listenerCount('error')).toBe(errorBaseline);
            expect(tts.closeCount).toBe(0);
          }
          if (mode === 'success') expect(onMetrics).toHaveBeenCalledTimes(3);
        } finally {
          await withTimeout(session.close(), 1_000);
        }
      },
    );
  });

  it('should require AgentTask to run inside task context', async () => {
    class TestTask extends AgentTask<string> {
      constructor() {
        super({ instructions: 'test task' });
      }
    }

    const task = new TestTask();
    await expect(task.run()).rejects.toThrow('must be executed inside a Task context');
  });

  it('should require AgentTask to run inside inline task context', async () => {
    class TestTask extends AgentTask<string> {
      constructor() {
        super({ instructions: 'test task' });
      }
    }

    const task = new TestTask();
    const wrapper = Task.from(async () => {
      return await task.run();
    });

    await expect(wrapper.result).rejects.toThrow(
      'should only be awaited inside function tools or the onEnter/onExit methods of an Agent',
    );
  });

  it('should allow AgentTask run from inline task context', async () => {
    class TestTask extends AgentTask<string> {
      constructor() {
        super({ instructions: 'test task' });
      }
    }

    const task = new TestTask();
    const oldAgent = new Agent({ instructions: 'old agent' });
    const mockSession = {
      currentAgent: oldAgent,
      _globalRunState: undefined,
      _updateActivity: async (agent: Agent) => {
        if (agent === task) {
          task.complete('ok');
        }
      },
    };

    const mockActivity = {
      agent: oldAgent,
      agentSession: mockSession,
      _onEnterTask: undefined,
      _addDrainBlockedTasks: vi.fn(),
      _withInlineTaskSlot: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
      llm: undefined,
      close: async () => {},
    };

    const wrapper = Task.from(async () => {
      const currentTask = Task.current();
      if (!currentTask) {
        throw new Error('expected task context');
      }
      _setActivityTaskInfo(currentTask, { inlineTask: true });
      return await agentActivityStorage.run(mockActivity as any, () => task.run());
    });

    await expect(wrapper.result).resolves.toBe('ok');
  });

  describe('AgentTask.create', () => {
    it('exposes complete on hook context', async () => {
      const task = AgentTask.create<string>({
        instructions: 'factory task',
        onEnter: (ctx) => {
          expect(ctx.agent).toBe(task);
          expect(ctx.id).toBe('default_agent');
          expect(ctx.instructions).toBe('factory task');
          ctx.complete('ok');
        },
      });
      const oldAgent = new Agent({ instructions: 'old agent' });
      const mockSession = {
        currentAgent: oldAgent,
        _globalRunState: undefined,
        _updateActivity: async (agent: Agent) => {
          if (agent === task) {
            await agent.onEnter();
          }
        },
      };
      const mockActivity = {
        agent: oldAgent,
        agentSession: mockSession,
        _onEnterTask: undefined,
        _addDrainBlockedTasks: vi.fn(),
        _withInlineTaskSlot: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
        llm: undefined,
        close: async () => {},
      };

      const wrapper = Task.from(async () => {
        const currentTask = Task.current();
        if (!currentTask) {
          throw new Error('expected task context');
        }
        _setActivityTaskInfo(currentTask, { inlineTask: true });
        return await agentActivityStorage.run(mockActivity as any, () => task.run());
      });

      await expect(wrapper.result).resolves.toBe('ok');
    });

    it('adapts stream node hooks between ReadableStream and AsyncIterable', async () => {
      const audioFrame = 'audio' as unknown as AudioFrame;
      const task = AgentTask.create<string>({
        instructions: 'factory task',
        async sttNode(ctx, audio) {
          async function* stream() {
            expect(ctx.agent).toBe(task);
            const frames: AudioFrame[] = [];
            for await (const frame of audio) {
              frames.push(frame);
            }
            expect(frames).toEqual([audioFrame]);
            yield 'transcript';
          }

          return stream();
        },
      });
      const audio = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(audioFrame);
          controller.close();
        },
      });

      const result = await task.sttNode(audio, {});

      expect(result).not.toBeNull();
      await expect(collectReadableStream(result!)).resolves.toEqual(['transcript']);
    });

    it('falls back to existing defaults for missing hooks', async () => {
      const audioFrame = 'audio' as unknown as AudioFrame;
      const audio = new ReadableStream<AudioFrame>({
        start(controller) {
          controller.enqueue(audioFrame);
          controller.close();
        },
      });
      const task = AgentTask.create<string>({ instructions: 'factory task' });

      const result = await task.realtimeAudioOutputNode(audio, {});

      expect(result).toBe(audio);
    });
  });

  it('should require AgentTask to run inside AgentActivity context', async () => {
    class TestTask extends AgentTask<string> {
      constructor() {
        super({ instructions: 'test task' });
      }
    }

    const task = new TestTask();
    const wrapper = Task.from(async () => {
      const currentTask = Task.current();
      if (!currentTask) {
        throw new Error('expected task context');
      }
      _setActivityTaskInfo(currentTask, { inlineTask: true });
      return await task.run();
    });

    await expect(wrapper.result).rejects.toThrow(
      'must be executed inside an AgentActivity context',
    );
  });

  it('should close old activity when current agent changes while AgentTask is pending', async () => {
    class TestTask extends AgentTask<string> {
      constructor() {
        super({ instructions: 'test task' });
      }
    }

    const task = new TestTask();
    const oldAgent = new Agent({ instructions: 'old agent' });
    const switchedAgent = new Agent({ instructions: 'switched agent' });
    const closeOldActivity = vi.fn(async () => {});

    const mockSession = {
      currentAgent: oldAgent as Agent,
      _globalRunState: undefined,
      _updateActivity: async (agent: Agent) => {
        if (agent === task) {
          mockSession.currentAgent = switchedAgent;
          task.complete('ok');
        }
      },
    };

    const mockActivity = {
      agent: oldAgent,
      agentSession: mockSession,
      _onEnterTask: undefined,
      _addDrainBlockedTasks: vi.fn(),
      _withInlineTaskSlot: async ({ fn }: { fn: () => Promise<unknown> }) => fn(),
      llm: undefined,
      close: closeOldActivity,
    };

    const wrapper = Task.from(async () => {
      const currentTask = Task.current();
      if (!currentTask) {
        throw new Error('expected task context');
      }
      _setActivityTaskInfo(currentTask, { inlineTask: true });
      return await agentActivityStorage.run(mockActivity as any, () => task.run());
    });

    await expect(wrapper.result).resolves.toBe('ok');
    expect(closeOldActivity).toHaveBeenCalledTimes(1);
  });

  it('runs parallel AgentTasks in turn', async () => {
    class DialogTask extends AgentTask<void> {
      constructor() {
        super({
          instructions: 'dialog task',
          tools: [
            tool({
              name: 'finish',
              description: 'Complete the dialog.',
              parameters: z.object({}),
              execute: async () => {
                this.complete(undefined);
                return 'done';
              },
            }),
          ],
        });
      }

      async onEnter() {
        this.session.generateReply({ instructions: 'dialog_greeting' });
      }
    }

    class ParallelDialogAgent extends Agent {
      outcomes: string[] = [];

      constructor() {
        super({
          instructions: 'root agent',
          tools: [
            tool({
              name: 'open_name_dialog',
              description: 'Collect the name.',
              parameters: z.object({}),
              execute: async () => this.open('name'),
            }),
            tool({
              name: 'open_email_dialog',
              description: 'Collect the email.',
              parameters: z.object({}),
              execute: async () => this.open('email'),
            }),
          ],
        });
      }

      private async open(which: string): Promise<string> {
        try {
          await new DialogTask().run();
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          this.outcomes.push(`${which}:refused`);
          return `${which} refused: ${error.message}`;
        }
        this.outcomes.push(`${which}:ran`);
        return `${which} captured`;
      }
    }

    const llm = new FakeLLM([
      {
        input: 'go',
        toolCalls: [
          { name: 'open_name_dialog', args: {} },
          { name: 'open_email_dialog', args: {} },
        ],
      },
      { input: 'instructions:dialog_greeting', content: 'what is it?' },
      { input: 'done', toolCalls: [{ name: 'finish', args: {} }] },
    ]);
    const agent = new ParallelDialogAgent();
    const session = new AgentSession({ llm });
    try {
      await session.start({ agent });

      await withTimeout(session.run({ userInput: 'go' }).wait(), 5000);
      const first = session.currentAgent;
      expect(first).toBeInstanceOf(DialogTask);

      await withTimeout(session.run({ userInput: 'done' }).wait(), 5000);
      const second = session.currentAgent;
      expect(second).toBeInstanceOf(DialogTask);
      expect(second).not.toBe(first);

      await withTimeout(session.run({ userInput: 'done' }).wait(), 5000);
      expect(session.currentAgent).toBe(agent);
    } finally {
      await closeWithTimeout(session);
    }

    expect(agent.outcomes.sort()).toEqual(['email:ran', 'name:ran']);
    const outputs = agent.chatCtx.items.filter(
      (item) =>
        item.type === 'function_call_output' &&
        (item.callId === 'fake_call_0' || item.callId === 'fake_call_1'),
    );
    expect(new Set(outputs.map((item) => item.callId))).toEqual(
      new Set(['fake_call_0', 'fake_call_1']),
    );
    expect(outputs.some((item) => item.output.includes('refused'))).toBe(false);
  }, 35_000);

  it('allows a nested AgentTask from a later turn', async () => {
    class InnerTask extends AgentTask<void> {
      constructor() {
        super({ instructions: 'inner task' });
      }

      async onEnter() {
        this.session.generateReply({ instructions: 'inner_greeting' });
      }
    }

    class OuterTask extends AgentTask<void> {
      constructor() {
        super({
          instructions: 'outer task',
          tools: [
            tool({
              name: 'start_inner',
              description: 'Transition into the inner task.',
              parameters: z.object({}),
              execute: async () => {
                await new InnerTask().run();
                this.complete(undefined);
                return 'inner completed';
              },
            }),
          ],
        });
      }

      async onEnter() {
        this.session.generateReply({ instructions: 'outer_greeting' });
      }
    }

    class RootAgent extends Agent {
      constructor() {
        super({
          instructions: 'root agent',
          tools: [
            tool({
              name: 'start_outer',
              description: 'Transition into the outer task.',
              parameters: z.object({}),
              execute: async () => {
                await new OuterTask().run();
                return 'outer completed';
              },
            }),
          ],
        });
      }
    }

    const llm = new FakeLLM([
      { input: 'go', toolCalls: [{ name: 'start_outer', args: {} }] },
      { input: 'instructions:outer_greeting', content: 'what is your name?' },
      { input: 'Dana', toolCalls: [{ name: 'start_inner', args: {} }] },
      { input: 'instructions:inner_greeting', content: 'and your date of birth?' },
    ]);
    const session = new AgentSession({ llm });
    try {
      await session.start({ agent: new RootAgent() });

      await withTimeout(session.run({ userInput: 'go' }).wait(), 5000);
      expect(session.currentAgent).toBeInstanceOf(OuterTask);

      await withTimeout(session.run({ userInput: 'Dana' }).wait(), 5000);
      expect(session.currentAgent).toBeInstanceOf(InnerTask);
    } finally {
      await closeWithTimeout(session);
    }
  }, 35_000);

  describe('Agent constructor option migration', () => {
    it('should set allowInterruptions to false via deprecated constructor field', () => {
      const agent = new Agent({ instructions: 'test', allowInterruptions: false });
      expect(agent.turnHandling?.interruption?.enabled).toBe(false);
    });

    it('should not set derived properties when no compatibility fields are provided', () => {
      const agent = new Agent({ instructions: 'test' });
      expect(agent.turnHandling).toBeUndefined();
    });

    it('should expose minConsecutiveSpeechDelay', () => {
      const agent = new Agent({ instructions: 'test', minConsecutiveSpeechDelay: 1.5 });
      expect(agent.minConsecutiveSpeechDelay).toBe(1.5);
    });

    it('should ignore deprecated constructor fields when turnHandling is provided', () => {
      const agent = new Agent({
        instructions: 'test',
        turnHandling: {
          endpointing: { minDelay: 999 },
          interruption: {},
          preemptiveGeneration: {},
          turnDetection: 'vad',
        },
        allowInterruptions: false,
      });
      expect(agent.turnHandling?.endpointing?.minDelay).toBe(999);
      expect(agent.turnHandling?.endpointing?.maxDelay).toBeUndefined();
      expect(agent.turnHandling?.interruption?.enabled).toBeUndefined();
      expect(agent.turnHandling?.turnDetection).toBe('vad');
    });

    it('should let turnHandling override deprecated constructor fields on conflicts', () => {
      const agent = new Agent({
        instructions: 'test',
        turnHandling: {
          endpointing: { minDelay: 999, maxDelay: 4000 },
          interruption: { enabled: true },
          preemptiveGeneration: {},
          turnDetection: 'vad',
        },
        allowInterruptions: false,
        turnDetection: 'stt',
      });
      expect(agent.turnHandling?.endpointing?.minDelay).toBe(999);
      expect(agent.turnHandling?.endpointing?.maxDelay).toBe(4000);
      expect(agent.turnHandling?.interruption?.enabled).toBe(true);
      expect(agent.turnHandling?.turnDetection).toBe('vad');
    });

    it('should set interruptionDetection from turnHandling.interruption.mode', () => {
      const agent = new Agent({
        instructions: 'test',
        turnHandling: {
          interruption: { mode: 'adaptive' },
          endpointing: {},
          preemptiveGeneration: {},
          turnDetection: undefined,
        },
      });
      expect(agent.turnHandling?.interruption?.mode).toBe('adaptive');
    });

    it('does not attribute a TTS recovery check to the speech that was playing', () => {
      const session = {
        options: {
          turnHandling: {
            endpointing: defaultEndpointingOptions,
            interruption: defaultInterruptionOptions,
          },
        },
        turnDetection: 'stt',
        vad: undefined,
        stt: undefined,
        llm: undefined,
        tts: undefined,
        interruptionDetection: undefined,
        _usageCollector: { collect: vi.fn() },
        usage: {},
        emit: vi.fn(),
      } as any;
      const activity = new AgentActivity(new Agent({ instructions: 'test' }) as any, session);
      const metric = (recovery?: boolean) => ({
        type: 'tts_metrics' as const,
        label: 'tts',
        requestId: 'req',
        timestamp: 0,
        ttfbMs: 1,
        durationMs: 1,
        audioDurationMs: 1,
        cancelled: false,
        charactersCount: 5,
        streamed: true,
        ...(recovery ? { recovery } : {}),
      });
      const real = metric();
      const check = metric(true);
      speechHandleStorage.run({ id: 'speech-1' } as any, () => {
        (activity as any).onMetricsCollected(real);
        (activity as any).onMetricsCollected(check);
      });
      expect(real.speechId).toBe('speech-1');
      expect(check.speechId).toBeUndefined();
      // both still count towards usage
      expect(session._usageCollector.collect).toHaveBeenCalledTimes(2);
    });

    it('should let AgentActivity prefer agent-level overrides over session defaults', () => {
      const agent = new Agent({
        instructions: 'test',
        turnHandling: {
          endpointing: { minDelay: 111, maxDelay: 222 },
          interruption: { enabled: false },
          preemptiveGeneration: {},
          turnDetection: 'manual',
        },
      });
      const session = {
        options: {
          turnHandling: {
            endpointing: defaultEndpointingOptions,
            interruption: defaultInterruptionOptions,
          },
        },
        turnDetection: 'stt',
        useTtsAlignedTranscript: true,
        vad: undefined,
        stt: undefined,
        llm: undefined,
        tts: undefined,
        interruptionDetection: undefined,
      } as any;

      const activity = new AgentActivity(agent as any, session);

      expect(activity.allowInterruptions).toBe(false);
      expect(activity.turnDetection).toBe('manual');
      expect(activity.turnHandling.endpointing?.minDelay).toBe(111);
      expect(activity.turnHandling.endpointing?.maxDelay).toBe(222);
    });

    it('should disable adaptive interruption detection in default mode when prerequisites are missing', () => {
      const previousRemoteEotUrl = process.env.LIVEKIT_REMOTE_EOT_URL;
      process.env.LIVEKIT_REMOTE_EOT_URL = 'http://localhost:9999';

      try {
        const agent = new Agent({ instructions: 'test' });
        const session = {
          options: {
            turnHandling: {
              endpointing: defaultEndpointingOptions,
              interruption: defaultInterruptionOptions,
            },
          },
          sessionOptions: {
            turnHandling: {
              endpointing: defaultEndpointingOptions,
              interruption: defaultInterruptionOptions,
            },
          },
          turnDetection: 'manual',
          useTtsAlignedTranscript: true,
          vad: {},
          stt: {
            capabilities: {
              alignedTranscript: true,
              streaming: true,
            },
          },
          llm: undefined,
          tts: undefined,
          interruptionDetection: undefined,
        } as any;

        const activity = new AgentActivity(agent as any, session);
        expect((activity as any).interruptionDetector).toBeUndefined();
      } finally {
        if (previousRemoteEotUrl === undefined) {
          delete process.env.LIVEKIT_REMOTE_EOT_URL;
        } else {
          process.env.LIVEKIT_REMOTE_EOT_URL = previousRemoteEotUrl;
        }
      }
    });

    it.each([
      ['word', true],
      [false, true],
      [false, false],
    ] as const)(
      'should resolve automatic adaptive interruption independently of STT alignment (%s, streaming=%s)',
      (alignedTranscript, streaming) => {
        const previousDevMode = process.env.LIVEKIT_DEV_MODE;
        const previousApiKey = process.env.LIVEKIT_API_KEY;
        const previousApiSecret = process.env.LIVEKIT_API_SECRET;
        process.env.LIVEKIT_DEV_MODE = '1';
        process.env.LIVEKIT_API_KEY = 'fake';
        process.env.LIVEKIT_API_SECRET = 'fake-secret';

        try {
          const activity = Object.create(AgentActivity.prototype) as any;
          activity.agent = {
            _llm: {},
            _stt: { capabilities: { alignedTranscript, streaming } },
            _vad: {},
            turnHandling: { interruption: { enabled: true }, turnDetection: 'stt' },
          };
          activity.agentSession = {
            _textOnly: false,
            interruptionDetection: undefined,
            turnDetection: 'stt',
          };
          activity.logger = { warn: vi.fn() };
          activity.onInterruptionMetricsCollected = vi.fn();
          activity.onInterruptionError = vi.fn();

          expect(activity.resolveInterruptionDetector()).toBeDefined();
        } finally {
          if (previousDevMode === undefined) delete process.env.LIVEKIT_DEV_MODE;
          else process.env.LIVEKIT_DEV_MODE = previousDevMode;
          if (previousApiKey === undefined) delete process.env.LIVEKIT_API_KEY;
          else process.env.LIVEKIT_API_KEY = previousApiKey;
          if (previousApiSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
          else process.env.LIVEKIT_API_SECRET = previousApiSecret;
        }
      },
    );

    it('should allow explicit adaptive interruption with an unaligned STT', () => {
      const previousDevMode = process.env.LIVEKIT_DEV_MODE;
      const previousRemoteEotUrl = process.env.LIVEKIT_REMOTE_EOT_URL;
      const previousApiKey = process.env.LIVEKIT_API_KEY;
      const previousApiSecret = process.env.LIVEKIT_API_SECRET;
      delete process.env.LIVEKIT_DEV_MODE;
      delete process.env.LIVEKIT_REMOTE_EOT_URL;
      process.env.LIVEKIT_API_KEY = 'fake';
      process.env.LIVEKIT_API_SECRET = 'fake-secret';

      try {
        const activity = Object.create(AgentActivity.prototype) as any;
        activity.agent = {
          _llm: {},
          _stt: { capabilities: { alignedTranscript: false, streaming: true } },
          _vad: {},
          turnHandling: {
            interruption: { enabled: true, mode: 'adaptive' },
            turnDetection: 'stt',
          },
        };
        activity.agentSession = {
          _textOnly: false,
          interruptionDetection: undefined,
          turnDetection: 'stt',
        };
        activity.logger = { warn: vi.fn() };
        activity.onInterruptionMetricsCollected = vi.fn();
        activity.onInterruptionError = vi.fn();

        expect(activity.resolveInterruptionDetector()).toBeDefined();
      } finally {
        if (previousDevMode !== undefined) process.env.LIVEKIT_DEV_MODE = previousDevMode;
        if (previousRemoteEotUrl !== undefined) {
          process.env.LIVEKIT_REMOTE_EOT_URL = previousRemoteEotUrl;
        }
        if (previousApiKey === undefined) delete process.env.LIVEKIT_API_KEY;
        else process.env.LIVEKIT_API_KEY = previousApiKey;
        if (previousApiSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
        else process.env.LIVEKIT_API_SECRET = previousApiSecret;
      }
    });

    it('should keep automatic adaptive interruption off in plain production', () => {
      const previousDevMode = process.env.LIVEKIT_DEV_MODE;
      const previousRemoteEotUrl = process.env.LIVEKIT_REMOTE_EOT_URL;
      delete process.env.LIVEKIT_DEV_MODE;
      delete process.env.LIVEKIT_REMOTE_EOT_URL;

      try {
        const activity = Object.create(AgentActivity.prototype) as any;
        activity.agent = {
          _llm: {},
          _stt: { capabilities: { alignedTranscript: 'word', streaming: true } },
          _vad: {},
          turnHandling: { interruption: { enabled: true }, turnDetection: 'stt' },
        };
        activity.agentSession = {
          _textOnly: false,
          interruptionDetection: undefined,
          turnDetection: 'stt',
        };
        activity.logger = { info: vi.fn(), warn: vi.fn() };

        expect(activity.resolveInterruptionDetector()).toBeUndefined();
      } finally {
        if (previousDevMode !== undefined) process.env.LIVEKIT_DEV_MODE = previousDevMode;
        if (previousRemoteEotUrl !== undefined) {
          process.env.LIVEKIT_REMOTE_EOT_URL = previousRemoteEotUrl;
        }
      }
    });

    it.each(['word', false] as const)(
      'should keep VAD interruption when explicitly selected (%s alignment)',
      (alignedTranscript) => {
        const activity = Object.create(AgentActivity.prototype) as any;
        activity.agent = {
          _llm: {},
          _stt: { capabilities: { alignedTranscript, streaming: true } },
          _vad: {},
          turnHandling: {
            interruption: { enabled: true, mode: 'vad' },
            turnDetection: 'stt',
          },
        };
        activity.agentSession = {
          _textOnly: false,
          interruptionDetection: undefined,
          turnDetection: 'stt',
        };
        activity.logger = { warn: vi.fn() };

        expect(activity.resolveInterruptionDetector()).toBeUndefined();
      },
    );

    it('should retain the session VAD for turn-detecting STT', () => {
      const vad = {};
      const activity = Object.create(AgentActivity.prototype) as any;
      activity.agent = { _vad: undefined };
      activity.agentSession = { _textOnly: false, vad };

      expect(activity.vad).toBe(vad);
    });

    it('should warn when session explicitly requests adaptive detection even if agent overrides it', () => {
      const activity = Object.create(AgentActivity.prototype) as any;
      activity.agent = {
        turnHandling: { interruption: { mode: 'vad' } },
        turnDetection: undefined,
      };
      activity.agentSession = {
        interruptionDetection: 'adaptive',
        turnDetection: 'manual',
      };
      activity.logger = { warn: vi.fn() };

      expect(activity.resolveInterruptionDetector()).toBeUndefined();
      expect(activity.logger.warn).toHaveBeenCalledWith(
        "interruptionDetection is provided, but it's not compatible with the current configuration and will be disabled",
      );
    });

    it('should disable adaptive interruption detection when interruptions are disabled', () => {
      const previousRemoteEotUrl = process.env.LIVEKIT_REMOTE_EOT_URL;
      process.env.LIVEKIT_REMOTE_EOT_URL = 'http://localhost:9999';

      try {
        const activity = Object.create(AgentActivity.prototype) as any;
        activity.agent = {
          turnHandling: {
            interruption: { enabled: false },
          },
          turnDetection: undefined,
          _stt: undefined,
          _vad: undefined,
          _llm: undefined,
        };
        activity.agentSession = {
          interruptionDetection: undefined,
          turnDetection: 'stt',
          sessionOptions: {
            turnHandling: {
              interruption: defaultInterruptionOptions,
              endpointing: defaultEndpointingOptions,
            },
          },
          stt: {
            capabilities: {
              alignedTranscript: true,
              streaming: true,
            },
          },
          vad: {},
          llm: undefined,
        };
        activity.logger = { warn: vi.fn() };

        expect(activity.resolveInterruptionDetector()).toBeUndefined();
        expect(activity.logger.warn).not.toHaveBeenCalled();
      } finally {
        if (previousRemoteEotUrl === undefined) {
          delete process.env.LIVEKIT_REMOTE_EOT_URL;
        } else {
          process.env.LIVEKIT_REMOTE_EOT_URL = previousRemoteEotUrl;
        }
      }
    });
  });
});
