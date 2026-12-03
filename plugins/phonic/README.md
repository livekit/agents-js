# @livekit/agents-plugin-phonic

Realtime voice AI integration for [Phonic](https://phonic.ai/) with LiveKit Agents.

## Usage

```typescript
// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type JobContext, ServerOptions, cli, defineAgent, llm, voice } from '@livekit/agents';
import * as phonic from '@livekit/agents-plugin-phonic';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const toggleLight = llm.tool({
  description: 'Toggle a light on or off. Available lights are A05, A06, A07, and A08.',
  parameters: z.object({
    light_id: z.string().describe('The ID of the light to toggle'),
    state: z.enum(['on', 'off']).describe('Whether to turn the light on or off'),
  }),
  execute: async ({ light_id, state }) => {
    console.log(`Turning ${state} light ${light_id}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return `Light ${light_id} turned ${state}`;
  },
});

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const agent = new voice.Agent({
      instructions: 'You are a helpful voice AI assistant named Alex.',
      tools: {
        toggle_light: toggleLight,
      },
    });

    const session = new voice.AgentSession({
      // Uses PHONIC_API_KEY environment variable when apiKey is not provided
      llm: new phonic.realtime.RealtimeModel({
        voice: 'sabrina',
        audioSpeed: 1.2,
      }),
    });

    await session.start({
      agent,
      room: ctx.room,
    });

    await ctx.connect();

    await session.generateReply({
      instructions: 'Greet the user, asking about their day.',
    });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
```

### Reusing tools with Phonic Responses

Convert an existing LiveKit `ToolContext` into the schema-only definitions accepted by Phonic's
Responses API:

```typescript
import * as phonic from '@livekit/agents-plugin-phonic';

const toolDefinitions = phonic.realtime.toPhonicToolDefinitions(toolContext);
```

The executable functions remain in the `ToolContext`; only their names, descriptions, and parameter
schemas are returned.

## Configuration

Set the `PHONIC_API_KEY` environment variable, or pass `apiKey` directly to `RealtimeModel`. All other options are optional.

| Option                               | Type                                       | Description                                                                                                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                             | `string`                                   | Phonic API key. Falls back to `PHONIC_API_KEY` environment variable                                                                                                                                                                                         |
| `model`                              | `string`                                   | Model name (default: `merritt`)                                                                                                                                                                                                                             |
| `phonicAgent`                        | `string`                                   | Phonic agent name. Options set explicitly here override agent settings                                                                                                                                                                                      |
| `voice`                              | `string`                                   | Voice ID — see [available voices](https://docs.phonic.ai/docs/build/agents/voices)                                                                                                                                                                          |
| `welcomeMessage`                     | `string`                                   | Message the agent says when the conversation starts. Ignored when `generateWelcomeMessage` is true                                                                                                                                                          |
| `generateWelcomeMessage`             | `boolean`                                  | Auto-generate the welcome message (ignores `welcomeMessage`)                                                                                                                                                                                                |
| `project`                            | `string`                                   | Project name (default: `main`)                                                                                                                                                                                                                              |
| `defaultLanguage`                    | `string`                                   | ISO 639-1 default language for recognition and speech                                                                                                                                                                                                       |
| `additionalLanguages`                | `string[]`                                 | Further ISO 639-1 codes (must not repeat `defaultLanguage`)                                                                                                                                                                                                 |
| `multilingualMode`                   | `'auto'` \| `'request'`                    | Per-utterance language detection vs. change on user request (recommended: `request`)                                                                                                                                                                        |
| `audioSpeed`                         | `number`                                   | Audio playback speed                                                                                                                                                                                                                                        |
| `phonicTools`                        | `string[]`                                 | Names of Phonic-side tools available to the assistant: [Webhook tools](https://docs.phonic.ai/docs/using-tools/tools_overview#webhook-tools) and [built-in tools](#built-in-tools) (`choose_not_to_respond`, `keypad_input`, `natural_conversation_ending`) |
| `boostedKeywords`                    | `string[]`                                 | Keywords to boost in speech recognition                                                                                                                                                                                                                     |
| `minWordsToInterrupt`                | `number`                                   | Minimum number of user words required to interrupt the assistant                                                                                                                                                                                            |
| `generateNoInputPokeText`            | `boolean`                                  | Auto-generate poke text when user is silent                                                                                                                                                                                                                 |
| `noInputPokeSec`                     | `number`                                   | Seconds of silence before sending poke message                                                                                                                                                                                                              |
| `noInputPokeText`                    | `string`                                   | Poke message text (ignored when `generateNoInputPokeText` is true)                                                                                                                                                                                          |
| `noInputEndConversationSec`          | `number`                                   | Seconds of silence before ending conversation                                                                                                                                                                                                               |
| `websocketTimeoutSec`                | `number`                                   | Seconds of inactivity before the Phonic websocket is closed                                                                                                                                                                                                 |
| `intelligenceLevel`                  | `'standard'` \| `'high'`                   | LLM intelligence level                                                                                                                                                                                                                                      |
| `isWelcomeMessageInterruptible`      | `boolean`                                  | When false, the welcome message cannot be interrupted                                                                                                                                                                                                       |
| `vadPrebufferDurationMs`             | `number`                                   | Voice-activity-detection prebuffer duration (ms)                                                                                                                                                                                                            |
| `vadMinSpeechDurationMs`             | `number`                                   | Minimum speech duration for VAD (ms)                                                                                                                                                                                                                        |
| `vadMinSilenceDurationMs`            | `number`                                   | Minimum silence duration for VAD (ms)                                                                                                                                                                                                                       |
| `vadThreshold`                       | `number`                                   | Voice-activity-detection threshold                                                                                                                                                                                                                          |
| `enableAssistantBackchannel`         | `boolean`                                  | When true, the assistant backchannels (e.g. "mm-hmm") while the user speaks                                                                                                                                                                                 |
| `assistantBackchannelAggressiveness` | `number`                                   | How aggressively the assistant backchannels (needs `enableAssistantBackchannel`)                                                                                                                                                                            |
| `pronunciationDictionary`            | `{ word, pronunciation }[]`                | Pronunciation entries; words must be unique                                                                                                                                                                                                                 |
| `templateVariables`                  | `Record<string, string>`                   | Variables substituted into the system prompt and welcome message                                                                                                                                                                                            |
| `enableRedaction`                    | `boolean`                                  | Redact PII/PHI from transcripts and bleep it from audio after the conversation                                                                                                                                                                              |
| `enableWatermarking`                 | `boolean`                                  | Embed an inaudible provenance watermark in generated audio. Adds a very small amount of latency                                                                                                                                                             |
| `mcpServers`                         | `string[]`                                 | Names of pre-configured MCP servers to make available (must be unique)                                                                                                                                                                                      |
| `observabilityIntegrations`          | `'braintrust'[]`                           | Observability integrations to forward traces to                                                                                                                                                                                                             |
| `configurationEndpoint`              | `{ url, headers?, timeout_ms? }` \| `null` | Endpoint the agent calls to fetch per-conversation configuration                                                                                                                                                                                            |
| `additionalParams`                   | `Record<string, unknown>`                  | Additional runtime parameters forwarded to Phonic                                                                                                                                                                                                           |
| `externalId`                         | `string`                                   | Your own identifier for the conversation, stored on the Phonic conversation                                                                                                                                                                                 |
| `dataRetentionPolicy`                | `object`                                   | Zero data retention, or when transcripts and audio are deleted (see [Data retention and external storage](#data-retention-and-external-storage))                                                                                                            |
| `externalStoragePolicy`              | `string \| null`                           | Name of an external storage policy that receives the transcript and audio. Requires zero data retention (see [Data retention and external storage](#data-retention-and-external-storage))                                                                   |
| `configsForTools`                    | `PhonicToolConfig[]`                       | Per-tool behavior overrides (see [Per-tool configuration](#per-tool-configuration))                                                                                                                                                                         |
| `onConversationCreated`              | `(conversationId: string) => void`         | Callback invoked with the Phonic conversation ID when the conversation is created                                                                                                                                                                           |

### Data retention and external storage

`dataRetentionPolicy` takes one of two shapes:

| Value                                                                                                                     | Behavior                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `{ zero_data_retention: true }`                                                                                           | Phonic retains no transcripts or audio for the conversation                                                 |
| `{ zero_data_retention: false, transcripts: { delete_after_hours: 24 }, audio_recordings: { delete_after_hours: null } }` | Phonic deletes each after the given number of hours (a positive whole number). `null` keeps it indefinitely |

`externalStoragePolicy` is the snake_case name of an [external storage policy](https://docs.phonic.ai/api-reference/external-storage-policies/create) in the same project. Phonic delivers the conversation's transcript and audio to that policy's bucket. It requires `{ zero_data_retention: true }`. `null` turns delivery off.

Both default to the Phonic agent's settings (`phonicAgent`), or to no retention limit and no external storage without one. Both are fixed for the conversation, so they can't be changed through `updateOptions`. Custom and zero data retention require Phonic's Enterprise plan; on other plans only the default never-delete policy is accepted. See [Data Retention](https://docs.phonic.ai/docs/platform/retention).

```typescript
new phonic.realtime.RealtimeModel({
  dataRetentionPolicy: { zero_data_retention: true },
  externalStoragePolicy: 'my_storage_policy',
});
```

### Per-tool configuration

`configsForTools` takes one entry per tool you want to customize. Each entry is keyed by the tool `name`; every other field is optional and falls back to the plugin default when omitted. Tools with no entry keep the defaults.

```typescript
new phonic.realtime.RealtimeModel({
  configsForTools: [
    { name: 'transfer_call', forbid_speech_after_tool_call: true },
    { name: 'submit_form', forbid_tool_call_after_speech: true },
  ],
});
```

| Field                             | Type                | Default  | Description                                                                                                                                                                                                                              |
| --------------------------------- | ------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                            | `string`            | —        | Tool this config applies to (required)                                                                                                                                                                                                   |
| `require_speech_before_tool_call` | `boolean`           | `false`  | Require the agent to speak before the tool can be called                                                                                                                                                                                 |
| `forbid_speech_after_tool_call`   | `boolean`           | `false`  | Suppress the auto-generated spoken reply after the tool. Use for tools that always hand off to another agent (a non-handoff tool set here would leave the agent silent). An async tool with `wait_for_response` still speaks its result. |
| `forbid_tool_call_after_speech`   | `boolean`           | `false`  | Drop the tool call if the agent already spoke this turn                                                                                                                                                                                  |
| `allow_tool_chaining`             | `boolean`           | `false`  | Allow another tool call immediately after this tool's output                                                                                                                                                                             |
| `execution_mode`                  | `'sync' \| 'async'` | `'sync'` | The agent waits for a sync tool's output before it continues, and a caller interruption marks the call interrupted. With an async tool it keeps talking while the tool runs and replies when the output arrives.                         |
| `wait_for_response`               | `boolean`           | `false`  | **Async tools only.** Keep the caller engaged and make no other tool calls until this tool's output arrives. Can't be combined with `allow_tool_chaining`.                                                                               |
| `uninterruptible`                 | `boolean`           | `false`  | **Sync tools only.** Caller speech can't interrupt the agent while this tool call is running.                                                                                                                                            |
| `can_run_during_user_speech`      | `boolean`           | `false`  | Let the agent call this tool while the caller is still speaking.                                                                                                                                                                         |
| `tool_call_output_timeout_ms`     | `number`            | `60000`  | How long Phonic waits for this tool's output.                                                                                                                                                                                            |
| `respond_after_sec`               | `number`            | —        | **`choose_not_to_respond` only.** Seconds to wait after the tool fires; if the user stays silent, the agent speaks a follow-up. Omit to keep the default (stay silent).                                                                  |
| `speech_before_tool_call`         | `string`            | —        | **`keypad_input` / `natural_conversation_ending` only.** `required` \| `optional` \| `suppressed`.                                                                                                                                       |

The plugin always sends tool calls with `wait_for_speech_before_tool_call` on; this is not configurable per tool.

Combinations Phonic rejects (`wait_for_response` on a sync tool or with `allow_tool_chaining`, `uninterruptible` on an async tool) throw when the model is created or updated, rather than ending the session.

For a slow lookup the agent should wait on, use an async tool with `wait_for_response` and `forbid_speech_after_tool_call`, and leave `allow_tool_chaining` off. The agent acknowledges the request, keeps the caller engaged without calling other tools, and speaks the result when it arrives. Without `forbid_speech_after_tool_call`, the agent may keep talking after the acknowledgement and guess at the result.

```typescript
new phonic.realtime.RealtimeModel({
  configsForTools: [
    {
      name: 'check_order_status',
      execution_mode: 'async',
      wait_for_response: true,
      forbid_speech_after_tool_call: true,
    },
  ],
});
```

> **Deprecated:** the top-level `forbidSpeechAfterToolCall: string[]` option still works but is deprecated — it now folds each listed tool into `configsForTools` as `forbid_speech_after_tool_call: true` (an explicit `configsForTools` entry wins) and logs a warning. Prefer `configsForTools`.

### Built-in tools

Phonic's built-in tools — `choose_not_to_respond`, `keypad_input`, `natural_conversation_ending` — are enabled by listing their names in `phonicTools`, alongside any Webhook tools. To configure one, add a `configsForTools` entry keyed by the same name (`respond_after_sec` for `choose_not_to_respond`; `speech_before_tool_call` for the other two). A built-in listed without a config uses its Phonic-side defaults.

```typescript
new phonic.realtime.RealtimeModel({
  phonicTools: ['choose_not_to_respond', 'keypad_input'],
  configsForTools: [{ name: 'choose_not_to_respond', respond_after_sec: 5 }],
});
```

If you already have an agent set up on the Phonic platform, you can use the `phonicAgent` option to specify the agent name. As a note, configuration options you set in the LiveKit Agents SDK will override the agent settings set on the Phonic platform. This means the system prompt you have set on the Phonic platform will be ignored in favor of the `instructions` field set on the LiveKit `voice.Agent`. Likewise, options explicitly set in the `RealtimeModel` constructor will override the Phonic agent's settings.

If you have Webhook tools set up on the Phonic platform, you can use `phonicTools` to make them available to your agent, together with Phonic's [built-in tools](#built-in-tools). Custom function tools you define on the LiveKit `voice.Agent` are also supported and run over the websocket.
