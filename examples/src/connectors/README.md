<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Connector Examples

These examples connect phone and WhatsApp calls to a LiveKit agent with [LiveKit Connectors](https://docs.livekit.io/telephony/connectors/), with no SIP trunk to provision. Each call joins a LiveKit room as a regular participant, so the agent code is unchanged.

Both examples reuse the support agent from [`../warm_transfer.ts`](../warm_transfer.ts). No new agent code is needed. The webhook servers dispatch that agent by its registered name (`warm-transfer` by default; set `AGENT_DISPATCH_NAME` to dispatch a different agent).

## Overview

1. **Twilio (`twilio_connector.ts`)**: A webhook server for [Twilio Media Streams](https://www.twilio.com/docs/voice/media-streams). When a call comes in, it calls `connectTwilioCall`, dispatches the agent, and returns TwiML that bridges the call into the room. A `dial` command places outbound calls through the Twilio REST API.
2. **WhatsApp (`whatsapp_connector.ts`)**: A webhook server for the [WhatsApp Business Calling API](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling). It accepts inbound calls with `acceptWhatsAppCall`, completes outbound calls with `connectWhatsAppCall`, and cleans up on the terminate event. A `dial` command starts outbound calls.

## Prerequisites

- Built workspace packages: `pnpm install && pnpm build` in the repository root. The connector API requires `livekit-server-sdk` 2.15.0 or later.
- A running agent. In one terminal, from `examples/`: `node --env-file=.env src/warm_transfer.ts dev`
- A LiveKit Cloud project with connectors enabled, and `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in `examples/.env`.
- A publicly reachable URL for the webhook server. For local development, a tunnel like ngrok works: `ngrok http 8080`.

Both servers verify webhook signatures by default and refuse to start without the secrets that verification needs: `TWILIO_AUTH_TOKEN` plus `TWILIO_WEBHOOK_URL` for Twilio, and `WHATSAPP_APP_SECRET` for WhatsApp. An unauthenticated webhook lets anyone trigger connector calls, so pass `serve --allow-unverified` only for local testing. Meta separately requires a verify token to register the webhook at all; the server always enforces that handshake.

All commands below run from the `examples/` directory.

## Twilio

| Variable             | Purpose                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `TWILIO_ACCOUNT_SID` | Account SID, for the `dial` command only                                                                  |
| `TWILIO_AUTH_TOKEN`  | Auth token. Signs inbound webhooks and authenticates the `dial` command                                   |
| `TWILIO_FROM_NUMBER` | Your Twilio number, for the `dial` command only                                                           |
| `TWILIO_WEBHOOK_URL` | The exact webhook URL configured in the Twilio console. Twilio signs it, so verification uses it verbatim |

1. Run the server: `node --env-file=.env src/connectors/twilio_connector.ts serve` (add `--allow-unverified` to skip signature verification while testing)
2. In the [Twilio Console](https://console.twilio.com), set your phone number's "A call comes in" webhook to `https://<your-tunnel>/twilio/voice` with HTTP POST.
3. Call your Twilio number. The agent answers.

For an outbound call: `node --env-file=.env src/connectors/twilio_connector.ts dial --to +15551234567`

## WhatsApp

| Variable                     | Purpose                                                                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `WHATSAPP_PHONE_NUMBER_ID`   | The business phone number ID from your Meta app                                                                                    |
| `WHATSAPP_API_KEY`           | A Meta access token                                                                                                                |
| `WHATSAPP_CLOUD_API_VERSION` | Cloud API version, default `26.0`. Use a version [the connector supports](https://docs.livekit.io/telephony/connectors/whatsapp/). |
| `WHATSAPP_VERIFY_TOKEN`      | A string you choose. Meta requires it when registering the webhook and echoes it in the verification handshake                     |
| `WHATSAPP_APP_SECRET`        | Your Meta app's App Secret (App Dashboard, Settings, Basic), which Meta uses to sign webhook payloads. Not the verify token        |

1. Enable calling on your WhatsApp Business number and subscribe your app to the `calls` webhook field. See the [Meta setup guide](https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks).
2. Run the server: `node --env-file=.env src/connectors/whatsapp_connector.ts serve` (add `--allow-unverified` to skip signature verification while testing)
3. Register `https://<your-tunnel>/whatsapp/webhook` as the webhook URL with your verify token.
4. Call your business number from WhatsApp. The agent answers.

For an outbound call, keep the server running and run: `node --env-file=.env src/connectors/whatsapp_connector.ts dial --to 15551234567`

Outbound WhatsApp calling requires [user permission](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling/user-call-permissions) and is not available in every country.

## Warm transfer

Twilio connector calls support the warm transfer workflow. The customer leg needs no changes. There are two ways to reach the supervisor:

- `WarmTransferTask` dials the supervisor over a SIP trunk that LiveKit manages. The reused agent from [`../warm_transfer.ts`](../warm_transfer.ts) already escalates this way when the SIP variables it describes are set.
- `TwilioConnectorWarmTransferTask` dials the supervisor through the Twilio connector with your own Twilio credentials, so no trunk is needed. See [`../twilio_connector_warm_transfer.ts`](../twilio_connector_warm_transfer.ts).

To try the connector path, run the Twilio connector warm transfer agent instead and point the webhook server at its dispatch name:

```bash
node --env-file=.env src/twilio_connector_warm_transfer.ts dev   # registers as "telephony-support-agent"
AGENT_DISPATCH_NAME=telephony-support-agent node --env-file=.env src/connectors/twilio_connector.ts serve
```

Calls then reach a support agent that escalates to a supervisor when asked, with the supervisor dialed through the connector too.

Warm transfer on WhatsApp connector calls is not supported yet.

### Preserve an inbound Twilio caller's number

Capture `From` and `CallToken` from the validated inbound Twilio voice webhook.
Keep them together in server-side state keyed by the inbound `CallSid`, and retrieve
them for the specific call requesting a transfer:

```ts
await new TwilioConnectorWarmTransferTask({
  phoneNumber: supervisorNumber,
  twilioFromNumber: agentPhoneNumber,
  originalCallerNumber: inboundFrom,
  twilioCallToken: inboundCallToken,
  chatCtx: this.chatCtx,
}).run();
```

The optional `twilioCallToken` is passed unchanged to Twilio's Calls API as
`CallToken`. The SDK does not add it to the connector request or TwiML. Keep the
token out of prompts, chat history, logs, and participant attributes.

`twilioFromNumber` is the agent/business Twilio number or verified caller ID.
`originalCallerNumber` must match the original incoming call's `From`; the token
does not authorize an arbitrary caller ID. Supplying a nonempty `twilioCallToken`
requires `originalCallerNumber`. Without a token (or with an empty token), the task
uses the business number, even when the original caller number is available.

If Twilio explicitly rejects the preservation attempt with HTTP 400 and
[error 21210 (unverified From)](https://www.twilio.com/docs/api/errors/21210) or
[error 21212 (invalid From)](https://www.twilio.com/docs/api/errors/21212) — the
latter covers withheld or anonymous inbound caller IDs — the task retries once
from the business number without the token. Other errors,
including network timeouts and failures after call creation, are not retried to
avoid duplicate calls. A failed fallback is propagated to the transfer workflow.

The [Twilio Calls API](https://www.twilio.com/docs/voice/api/call-resource#create-a-call)
supports CallToken directly, so this workflow does not require a Twilio conference.

### Preserve the caller's number on a Telnyx SIP trunk

This applies to the SIP trunk path (`WarmTransferTask`) only when your outbound trunk
terminates on Telnyx. Other SIP providers have their own caller-ID rules; keep
[`../warm_transfer.ts`](../warm_transfer.ts) as it is for them.

For an inbound call from customer A to your Telnyx number B, followed by a transfer
to supervisor C, [Telnyx requires](https://support.telnyx.com/en/articles/13117410-how-external-call-transfers-work):

- The original A-to-B call must still be active when dialing C.
- The outbound call must present A as the caller and include a SIP `Diversion`
  header identifying B.

Pass the caller's number and the `Diversion` header through `sipNumber` and
`sipHeaders`. Read both numbers from the inbound SIP participant linked to the
session. The `Diversion` header identifies number B.

In `../warm_transfer.ts`, add `getJobContext` to the `@livekit/agents` import
and import `ParticipantKind` from `@livekit/rtc-node`. Add this helper:

```ts
type CallerId = { sipNumber?: string; sipHeaders?: Record<string, string> };
const E164 = /^\+[1-9][0-9]{1,14}$/;

function telnyxCallerId(callerIdentity: string | undefined): CallerId {
  const fallback: CallerId = { sipNumber: SIP_NUMBER };
  if (!callerIdentity) return fallback;

  const caller = getJobContext().room.remoteParticipants.get(callerIdentity);
  if (caller?.kind !== ParticipantKind.SIP || !caller.attributes['sip.ruleID']) return fallback;

  const customerNumber = caller.attributes['sip.phoneNumber'] ?? '';
  const telnyxNumber = caller.attributes['sip.trunkPhoneNumber'] ?? '';
  if (!E164.test(customerNumber) || !E164.test(telnyxNumber)) return fallback;
  return {
    sipNumber: customerNumber,
    sipHeaders: { Diversion: `<sip:${telnyxNumber}@sip.telnyx.com>;reason=unconditional` },
  };
}
```

Change the `SupportAgent` constructor to `constructor(callerIdentity: string | undefined)`.
Replace `sipNumber: SIP_NUMBER,` in the `WarmTransferTask` options with:

```ts
...telnyxCallerId(callerIdentity),
```

Pass the same caller identity to the session and to `SupportAgent`. The entrypoint
below assumes a dedicated room with one caller. If other participants can join,
pass your caller's identity to `ctx.waitForParticipant(identity)`.

In `../warm_transfer.ts`, replace the `session.start` call with:

```ts
await ctx.connect();
const caller = ctx.room.isConnected ? await ctx.waitForParticipant() : undefined;
await session.start({
  agent: new SupportAgent(caller?.identity),
  room: ctx.room,
  inputOptions: {
    participantIdentity: caller?.identity,
    noiseCancellation: BackgroundVoiceCancellation(),
  },
});
```

In the [Telnyx trunk setup](https://docs.livekit.io/sip/quickstarts/configuring-telnyx-trunk/),
set both the inbound origination and destination number formats to `+E.164`.
Set `LIVEKIT_SIP_OUTBOUND_TRUNK` to an outbound trunk that terminates on Telnyx and
`LIVEKIT_SIP_NUMBER` to your business number. No CallToken or Telnyx-specific SDK
option is needed.

- If either number is missing or not in E.164 form, the supervisor sees
  `LIVEKIT_SIP_NUMBER`. The customer's call stays connected while the supervisor is
  briefed, which satisfies the active-call requirement.
- If Telnyx rejects the call, the task fails and the customer conversation resumes;
  there is no automatic retry from the business number.
- For `403 Unverified origination number D51`, check that the A-to-B call is still
  active and that `Diversion` names the Telnyx number B that received the call.

### Preserve the caller's number on Twilio Elastic SIP Trunking

This applies to the SIP trunk path (`WarmTransferTask`) only when your outbound trunk
terminates on Twilio Elastic SIP Trunking. Other SIP providers do not use this header;
keep [`../warm_transfer.ts`](../warm_transfer.ts) as it is for them.

With Twilio's [immutable call forwarding](https://www.twilio.com/en-us/changelog/elastic-sip-trunking---immutable-call-forwarding-with-calltoken-)
(public beta), Elastic SIP Trunking adds an `X-Twilio-CallToken` header to each inbound
trunk call. Sending that header back unchanged on the outbound call, with the
customer's number as the caller, lets Twilio show the customer's number to the
supervisor. Pass the caller's number and the token through `sipNumber` and
`sipHeaders`. Read both values from the inbound SIP participant linked to the
session.

In `../warm_transfer.ts`, add `getJobContext` to the `@livekit/agents` import
and import `ParticipantKind` from `@livekit/rtc-node`. Add this helper:

```ts
type CallerId = { sipNumber?: string; sipHeaders?: Record<string, string> };

async function twilioCallerId(callerIdentity: string | undefined): Promise<CallerId> {
  const fallback: CallerId = { sipNumber: SIP_NUMBER };
  if (!callerIdentity) return fallback;

  const room = getJobContext().room;
  const caller = room.remoteParticipants.get(callerIdentity);
  if (caller?.kind !== ParticipantKind.SIP || !caller.attributes['sip.ruleID']) return fallback;

  const callerNumber = caller.attributes['sip.phoneNumber'];
  if (!callerNumber || !room.localParticipant) return fallback;
  try {
    const response = await room.localParticipant.performRpc({
      destinationIdentity: caller.identity,
      method: 'lk.sip.GetRemoteHeaders',
      payload: JSON.stringify({ include: ['X-Twilio-CallToken'] }),
    });
    const headers: Record<string, unknown> = JSON.parse(response)?.headers ?? {};
    const token = Object.entries(headers).find(
      ([name]) => name.toLowerCase() === 'x-twilio-calltoken',
    )?.[1];
    return typeof token === 'string' && token
      ? { sipNumber: callerNumber, sipHeaders: { 'X-Twilio-CallToken': token } }
      : fallback;
  } catch {
    return fallback;
  }
}
```

Change the `SupportAgent` constructor to `constructor(callerIdentity: string | undefined)`.
Replace `sipNumber: SIP_NUMBER,` in the `WarmTransferTask` options with:

```ts
...(await twilioCallerId(callerIdentity)),
```

Pass the same caller identity to the session and to `SupportAgent`. The entrypoint
below assumes a dedicated room with one caller. If other participants can join,
pass your caller's identity to `ctx.waitForParticipant(identity)`.

In `../warm_transfer.ts`, replace the `session.start` call with:

```ts
await ctx.connect();
const caller = ctx.room.isConnected ? await ctx.waitForParticipant() : undefined;
await session.start({
  agent: new SupportAgent(caller?.identity),
  room: ctx.room,
  inputOptions: {
    participantIdentity: caller?.identity,
    noiseCancellation: BackgroundVoiceCancellation(),
  },
});
```

Set `LIVEKIT_SIP_OUTBOUND_TRUNK` to an outbound trunk that terminates on Twilio Elastic
SIP Trunking and `LIVEKIT_SIP_NUMBER` to your business number, and enroll your Twilio
account in the CallToken beta; without it, Twilio sends no token. No inbound header
mapping is needed: `lk.sip.GetRemoteHeaders` reads the header from the caller's SIP
leg. Do not map `X-Twilio-CallToken` into participant attributes.

- If the caller has no SIP number or token, the supervisor sees `LIVEKIT_SIP_NUMBER`.
  The token is valid only with the customer's number from the same inbound call.
- If Twilio rejects the forwarded call, the task fails and the customer conversation
  resumes; there is no automatic retry from the business number.
- Twilio tokens can exceed 1 KB. LiveKit accepts SIP header values up to 4 KB;
  self-hosted SIP servers built on older `livekit/protocol` releases reject values over
  1,024 bytes before dialing.
- Keep the token out of prompts, chat history, and logs. RPC responses are recorded in
  traces as PII (`lk.pii.rpc.response`), so keep PII redaction on if you export traces.
- LiveKit SIP can also populate `sip.twilio.callToken` on the participant.
  The SDK can copy that attribute to traces as `lk.sip.twilio.callToken`,
  which PII redaction leaves intact.

## Connectors and SIP

Connectors are one of two telephony paths. SIP trunking (see [`../telephony/amd.ts`](../telephony/amd.ts)) stays the recommended path when you are starting fresh: it works with any provider and LiveKit manages routing with dispatch rules. Use the connector when your call logic already lives in Twilio, or for WhatsApp, which has no phone number to trunk.

For setup instructions and more details, see the [main README](../../../README.md).
