// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import * as proto from './api_proto.js';

const chunk = (type: string, message: Record<string, unknown> = {}) =>
  JSON.stringify({ event_id: 'e', type, message: { type, ...message } });

describe('Muse Realtime Voice protocol', () => {
  it('builds the canonical handshake', () => {
    const config = proto.defaultSessionConfig({
      instructions: 'hi',
      voice: 'rain',
      turnDetection: 'manual_endpointing',
      createResponse: false,
      maxOutputTokens: 512,
      delegation: 'RESPONSES',
      tools: [
        {
          type: 'function',
          name: 'f',
          description: 'does f',
          parameters: { type: 'object', properties: { x: { type: 'integer' } } },
        },
      ],
      responsesModel: 'backend-model',
      responsesInstructions: 'Be exact.',
      reasoningEffort: 'low',
      preseededHistory: [
        ['user', 'a'],
        ['assistant', 'b'],
      ],
    });
    const pcm = { type: 'audio/pcm', rate: 24000 };
    expect(proto.buildHandshake(config, 'Bearer k')).toEqual({
      model: 'muse-realtime-voice-1.0',
      session: {
        audio: {
          input: {
            format: pcm,
            turn_detection: {
              create_response: false,
              vad_settings: { type: 'manual_endpointing' },
            },
          },
          output: { format: pcm, voice: 'rain' },
        },
        instructions: 'hi',
        max_output_tokens: 512,
        delegation: {
          type: 'RESPONSES',
          responses: {
            model: 'backend-model',
            instructions: 'Be exact.',
            tools: [
              {
                type: 'function',
                name: 'f',
                description: 'does f',
                parameters: { type: 'object', properties: { x: { type: 'integer' } } },
              },
            ],
            reasoning: { effort: 'low' },
          },
        },
        preseeded_history: [
          { role: 'user', text: 'a' },
          { role: 'assistant', text: 'b' },
        ],
      },
      authorization: { access_token: 'Bearer k' },
    });
  });

  it('estimates, truncates, and trims by the server token limits', () => {
    expect(proto.estimateTokens('')).toBe(0);
    expect(proto.estimateTokens('abc')).toBe(1);
    expect(proto.estimateTokens('abcd')).toBe(2);
    expect(proto.estimateTokens('你好')).toBe(2);
    expect(proto.estimateTokens('é ok')).toBe(2);
    expect(proto.truncateToTokens('x'.repeat(10), 3)).toBe('x'.repeat(9));
    expect(proto.truncateToTokens('ab你好', 2)).toBe('ab你');
    const history: proto.HistoryItem[] = [
      ['user', 'x'.repeat(20_000)],
      ['assistant', 'y'.repeat(20_000)],
      ['user', 'z'.repeat(10)],
    ];
    expect(proto.trimHistory(history)).toEqual(history.slice(1));
    const long = Array.from({ length: 5 }, (_, i) => ['user', String(i).repeat(8_000)] as const);
    expect(proto.trimHistory(long.slice())).toEqual(long.slice(2));
    expect(
      proto.trimHistory([
        ['user', '你'.repeat(5_000)],
        ['assistant', '好'.repeat(5_000)],
      ]),
    ).toEqual([['assistant', '好'.repeat(5_000)]]);
  });

  it('counts instruction, delegation, and history token limits', () => {
    expect(proto.MAX_HISTORY_TOKENS).toBe(8_192);
    expect(proto.MAX_INSTRUCTIONS_TOKENS).toBe(16_384);
    expect(proto.MAX_DELEGATION_INSTRUCTIONS_TOKENS).toBe(4_096);
    expect(() =>
      proto.validateSessionConfig(
        proto.defaultSessionConfig({ instructions: '字'.repeat(20_000) }),
      ),
    ).toThrow(/16384 tokens/);
    expect(() =>
      proto.validateSessionConfig(
        proto.defaultSessionConfig({
          delegation: 'CLIENT',
          backendDescription: '字'.repeat(5_000),
        }),
      ),
    ).toThrow(/4096 tokens/);
    expect(() =>
      proto.validateSessionConfig(
        proto.defaultSessionConfig({
          instructions: '字'.repeat(proto.MAX_INSTRUCTIONS_TOKENS),
          language: 'Spanish',
        }),
      ),
    ).toThrow(/16384 tokens/);
  });

  it('reduces schemas to the supported subset and inlines refs', () => {
    expect(
      proto.sanitizeSchema({
        $defs: {
          Address: {
            type: 'object',
            properties: { city: { type: 'string', minimum: 1 } },
            required: ['city'],
          },
          Color: { enum: ['red', 'blue'], type: 'string' },
        },
        title: 'Args',
        type: 'object',
        additionalProperties: false,
        properties: {
          address: { $ref: '#/$defs/Address' },
          color: { anyOf: [{ $ref: '#/$defs/Color' }, { type: 'null' }], default: null },
          party: { enum: [1, 2, 3], type: 'integer' },
          vip: { const: true, type: 'boolean' },
        },
        required: ['address', 'party', 'ghost'],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        address: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
        color: { type: 'string', enum: ['red', 'blue'] },
        party: { type: 'integer', enum: [1, 2, 3] },
        vip: { type: 'boolean', enum: [true] },
      },
      required: ['address', 'party'],
    });
  });

  it('uses envelopes for every client event', () => {
    const events = [
      proto.buildAudioAppend(Uint8Array.from([1, 2])),
      proto.buildCommit(),
      proto.buildResponseCreate(),
      proto.buildResponseCancel(),
      proto.buildDeveloperInstruction('be brief'),
      proto.buildDelegationOutput('d', 'res'),
      proto.buildDelegationToolOutput('c', 'out'),
      proto.buildDelegationResponseCreate(),
    ];
    for (const event of events) {
      expect(event.event_id).toBeTruthy();
      expect(event.type).toBe(event.message.type);
    }
    expect(proto.buildAudioAppend(Uint8Array.from([1, 2])).message.audio).toBe('AQI=');
    expect(proto.buildResponseCancel('resp-1').message).toEqual({
      type: 'response.cancel',
      response_id: 'resp-1',
    });
    expect(proto.buildDelegationToolOutput('c', 'out').message.item).toEqual({
      type: 'function_call_output',
      call_id: 'c',
      output: { type: 'text', value: 'out' },
    });
  });

  it('parses every used server event and survives garbage', () => {
    const cases: Array<[string, proto.ServerEvent['kind']]> = [
      [chunk('session.created', { session: {} }), 'sessionStarted'],
      [chunk('input_audio_buffer.speech_started', { item_id: 'i' }), 'speechStarted'],
      [chunk('input_audio_buffer.speech_stopped', { item_id: 'i' }), 'speechStopped'],
      [
        chunk('conversation.item.input_audio_transcription.delta', {
          item_id: 'i',
          delta: 'he',
        }),
        'inputTranscript',
      ],
      [chunk('response.created', { response: { id: 'r' } }), 'responseStarted'],
      [
        chunk('response.output_audio.delta', {
          response_id: 'r',
          delta: Buffer.from([1, 0, 1, 0]).toString('base64'),
        }),
        'audioDelta',
      ],
      [
        chunk('response.output_audio_transcript.delta', { response_id: 'r', delta: 'x' }),
        'outputTranscriptDelta',
      ],
      [
        chunk('response.done', {
          response: {
            id: 'r',
            status: 'failed',
            status_details: { type: 'failed', error: { message: 'overloaded' } },
            usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42 },
          },
        }),
        'responseDone',
      ],
      [chunk('conversation.delegation.created', { delegation_id: 'd' }), 'delegationCreated'],
      [
        chunk('delegation.tool_call', {
          delegation_id: 'd',
          call_id: 'c',
          name: 'f',
          arguments: { x: 1 },
        }),
        'delegationToolCall',
      ],
      [chunk('delegation.response.done', { delegation_id: 'd' }), 'delegationDone'],
      [chunk('safety_violation', { violation_type: 'PROMPT' }), 'safetyViolation'],
      [chunk('error', { error: { type: 'invalid_request_error', message: 'm' } }), 'error'],
      [chunk('conversation.item.added', { item: { role: 'user' } }), 'itemAdded'],
      [chunk('response.output_item.added', { item: {} }), 'unknown'],
    ];
    expect(cases.map(([raw]) => proto.parseServerMessage(raw).kind)).toEqual(
      cases.map(([, kind]) => kind),
    );
    const call = proto.parseServerMessage(cases[9]![0]);
    expect(call).toMatchObject({ arguments: '{"x":1}' });
    for (const junk of ['nope', '[1]', 'null', Uint8Array.from([0, 1])]) {
      expect(proto.parseServerMessage(junk)).toEqual({ kind: 'unknown' });
    }
  });

  it('parses item ids, cancellation reasons, usage details, and malformed frames', () => {
    expect(
      proto.parseServerMessage(
        chunk('conversation.item.added', { item: { id: 'msg-1', role: 'assistant' } }),
      ),
    ).toMatchObject({ kind: 'itemAdded', itemId: 'msg-1', role: 'assistant' });
    expect(
      proto.parseServerMessage(chunk('conversation.item.deleted', { item_id: 'msg-1' })),
    ).toEqual({ kind: 'itemDeleted', itemId: 'msg-1' });
    expect(
      proto.parseServerMessage(
        chunk('response.done', {
          response: {
            id: 'resp-1',
            status: 'cancelled',
            status_details: { reason: 'client_cancelled' },
            usage: { total_tokens: 'bad' },
          },
        }),
      ),
    ).toMatchObject({
      kind: 'responseDone',
      reason: 'client_cancelled',
      usage: { totalTokens: 0 },
    });
    expect(
      proto.parseServerMessage(
        chunk('delegation.response.done', {
          delegation_id: 'dlg-1',
          usage: {
            input_tokens: 1013,
            input_tokens_details: { cached_tokens: 753, cache_write_tokens: 7 },
            output_tokens: 202,
            output_tokens_details: { reasoning_tokens: 102 },
            total_tokens: 1215,
          },
        }),
      ),
    ).toMatchObject({
      kind: 'delegationDone',
      usage: {
        inputTokens: 1013,
        outputTokens: 202,
        cachedTokens: 753,
        cacheWriteTokens: 7,
        reasoningTokens: 102,
      },
    });
    expect(
      proto.parseServerMessage(
        JSON.stringify({
          event_id: 'e',
          type: 'response.output_audio.delta',
          message: null,
        }),
      ),
    ).toMatchObject({ kind: 'audioDelta', responseId: undefined, audio: { byteLength: 0 } });
  });

  it('builds delegation instructions and default instructions exactly', () => {
    const generic = proto.defaultSessionConfig({ delegation: 'CLIENT' });
    expect(proto.delegationInstructions(generic)).toBe(
      '## Delegated Backend Capabilities\n\nThe backend can use these tools:\n' +
        "- `delegate`: Look up information and take actions on the user's behalf.",
    );
    const lines = proto.defaultSessionConfig({
      delegation: 'CLIENT',
      backendDescription: '- Check order status.\n- Explain returns.',
    });
    expect(proto.delegationInstructions(lines)).toContain(
      '- Check order status.\n- Explain returns.',
    );
    expect(proto.buildHandshake(proto.defaultSessionConfig(), 'k')).toMatchObject({
      session: { instructions: proto.DEFAULT_INSTRUCTIONS },
    });
    expect(proto.replyNudge(undefined)).toBe(proto.START_INSTRUCTION);
    expect(proto.replyNudge('assistant')).toBe(proto.CONTINUE_INSTRUCTION);
    expect(proto.replyNudge('user')).toBeUndefined();
  });
});
