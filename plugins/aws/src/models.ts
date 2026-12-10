// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Amazon Bedrock model IDs with known support for the Converse streaming API.
 *
 * @remarks
 * Any Bedrock model ID, cross-region inference profile ID (e.g. `us.amazon.nova-pro-v1:0`) or
 * inference profile ARN is accepted. See
 * https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference-supported-models-features.html
 */
export type ChatModels =
  | 'global.amazon.nova-2-lite-v1:0'
  | 'amazon.nova-2-lite-v1:0'
  | 'amazon.nova-micro-v1:0'
  | 'amazon.nova-lite-v1:0'
  | 'amazon.nova-pro-v1:0'
  | 'amazon.nova-premier-v1:0'
  | (string & Record<never, never>);
