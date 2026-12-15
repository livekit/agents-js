<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# AWS plugin for LiveKit Agents

Support for [Amazon Bedrock](https://aws.amazon.com/bedrock/) LLMs in LiveKit Agents for Node.js,
through the [Converse streaming API](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html).

See https://docs.livekit.io/agents/integrations/aws/ for more information.

## Installation

```bash
pnpm add @livekit/agents-plugin-aws
```

## Credentials

The plugin uses the
[AWS SDK default credential provider chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html):
environment variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`), the
shared config and credentials files (`AWS_PROFILE`), SSO, and container or instance roles. Pass
`credentials` to set them explicitly.

The region defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1`.

## Usage

```typescript
import { voice } from '@livekit/agents';
import * as aws from '@livekit/agents-plugin-aws';

const session = new voice.AgentSession({
  llm: new aws.LLM({
    model: 'global.amazon.nova-2-lite-v1:0',
    region: 'us-east-1',
    temperature: 0.7,
  }),
  // stt, tts, ...
});
```

`model` accepts any Bedrock model ID, cross-region inference profile ID (for example
`us.anthropic.claude-sonnet-4-6`) or inference profile ARN. When it is not set, the plugin reads
`BEDROCK_INFERENCE_PROFILE_ARN` and falls back to `global.amazon.nova-2-lite-v1:0`. Some models,
including Nova 2 Lite, can only be called through an inference profile ID such as this one.

### Prompt caching

For models that support
[prompt caching](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html), the
plugin can add cache points to the system prompt, the tool definitions and the conversation:

```typescript
const bedrock = new aws.LLM({
  model: 'us.anthropic.claude-haiku-4-5',
  cacheSystem: true,
  cacheTools: true,
  cacheMessages: true,
});
```

### Tool result status

Bedrock only accepts the tool result `status` field for Amazon Nova and Anthropic Claude 3 and 4
models. The plugin detects support from the model ID and leaves the field out for other models, so
a failed tool is reported as an error only where the model can read it:

```typescript
const bedrock = new aws.LLM({
  model: 'us.anthropic.claude-sonnet-4-6',
  supportsToolResultStatus: true,
});
```

Set `supportsToolResultStatus` explicitly for an application inference profile, since its model
is hidden.

### Application inference profiles

The plugin drops `temperature` and `topP` for models that reject them, detected from the model ID.
An application inference profile ARN hides the underlying model, so set `supportsSamplingParams`
yourself when the profile targets one of those models:

```typescript
const bedrock = new aws.LLM({
  model: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile',
  supportsSamplingParams: false,
});
```
