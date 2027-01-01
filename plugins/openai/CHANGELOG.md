# @livekit/agents-plugin-openai

## 1.12.2

### Patch Changes

- Default OpenAI Chat Completions and Responses LLMs to `gpt-5.4`. Preserve temperature and top-p when GPT-5.4 reasoning is off. Warn and omit unsupported `prompt_cache_options` on known OpenAI models before GPT-5.6. - [#3329](https://github.com/livekit/agents-js/pull/3329) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Check OpenAI function tool restrictions after applying request overrides. Add GPT-6.3 Astra support. - [#3170](https://github.com/livekit/agents-js/pull/3170) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Updated dependencies: @livekit/agents@1.12.2

## 1.12.1

### Patch Changes

- Add the VLM Run plugin with OpenAI-compatible vision-language chat models and System One decisions. - [#3200](https://github.com/livekit/agents-js/pull/3200) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
  Support stream read timeouts for OpenAI-compatible plugins that opt in.
- Add Fish Audio's speech-to-speech Realtime API model. - [#3210](https://github.com/livekit/agents-js/pull/3210) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Add an OpenAI DecisionModel for batched probability, choice, and score decisions. - [#3198](https://github.com/livekit/agents-js/pull/3198) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Updated dependencies: @livekit/agents@1.12.1

## 1.12.0

### Minor Changes

- LiveKit Agents for Node.js and all of its plugins now require Node.js 22 or later. The Google plugin adds Gemini Decisions and upgrades `@google/genai` to 3.2.0. Existing Gemini Developer API and Vertex AI clients keep their default API versions. - [#2975](https://github.com/livekit/agents-js/pull/2975) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))

### Patch Changes

- Use stable log messages and structured diagnostic fields. Keep provider text and conversation data redactable. - [#3163](https://github.com/livekit/agents-js/pull/3163) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Updated dependencies: @livekit/agents@1.12.0

## 1.11.1

### Patch Changes

- Add a `withModal()` convenience method for creating Modal-hosted OpenAI-compatible LLMs. - [#3115](https://github.com/livekit/agents-js/pull/3115) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
  Omit tool fields when no function tools are available and preserve an explicit zero temperature in OpenAI chat completions.
  Keep the LiveKit worker token on gateway requests when using the shared chat stream.
- Updated dependencies: @livekit/agents@1.11.1

## 1.11.0

### Patch Changes

- Updated dependencies [[`462e54b`](https://github.com/livekit/agents-js/commit/462e54b7fc7d5f65e1c39c49f4be61aab003cd3c), [`5fa40c3`](https://github.com/livekit/agents-js/commit/5fa40c3e108ea47487678be8e281183dbd6d0da2), [`54cd068`](https://github.com/livekit/agents-js/commit/54cd068645b4bfb1729dfdbafd55ec36cf4e379e), [`9155a34`](https://github.com/livekit/agents-js/commit/9155a349ce01957374f12758199c4dd54a332df0), [`669d7d1`](https://github.com/livekit/agents-js/commit/669d7d1fcd567e7067b514eab1f0dbecb82b1b16), [`b86ba76`](https://github.com/livekit/agents-js/commit/b86ba76fed1726916c6cee81034c9505366a10e4), [`f170f63`](https://github.com/livekit/agents-js/commit/f170f632142cf71d7e17b99cefff9cac3135ffc7), [`0e78274`](https://github.com/livekit/agents-js/commit/0e78274971de67377615852d6db5831b18fd549a), [`556fcc1`](https://github.com/livekit/agents-js/commit/556fcc1ee285164557a459ca4b0ef7780a88118e), [`e9e8bd7`](https://github.com/livekit/agents-js/commit/e9e8bd72b8a5f54c2dd4e09851afaf63235232b6), [`3b80d1b`](https://github.com/livekit/agents-js/commit/3b80d1b37c5b0ed386ecdebfc150ff4ae4df76e1)]:
  - @livekit/agents@1.11.0

## 1.10.1

### Patch Changes

- Updated dependencies [[`393a962`](https://github.com/livekit/agents-js/commit/393a9622d30dfa292237929383cb85291ab237df), [`3629c58`](https://github.com/livekit/agents-js/commit/3629c58eaaac5231c456ed8e5654abc2669b7ac7), [`5045892`](https://github.com/livekit/agents-js/commit/5045892ba334769f2639966353939f9916251844), [`6efe6e3`](https://github.com/livekit/agents-js/commit/6efe6e31f69e88ec1fe5ed8acfbbf33d7ea4dbbc), [`5dcb15f`](https://github.com/livekit/agents-js/commit/5dcb15f3d52abdaabf7cc0d1b1df5e604cf266a8), [`ba51ee9`](https://github.com/livekit/agents-js/commit/ba51ee9e220a14fa9e333062b5a1c7e180410670), [`469c317`](https://github.com/livekit/agents-js/commit/469c317645b971fc53178fe06b68195847d94d2a), [`03a8821`](https://github.com/livekit/agents-js/commit/03a88211113dbec0f431d9cd5148115e942396f1)]:
  - @livekit/agents@1.10.1

## 1.10.0

### Minor Changes

- Add GPT-Live Decisions delegation, transcript triggers, manual evaluations, and decision events. - [#2939](https://github.com/livekit/agents-js/pull/2939) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

### Patch Changes

- Updated dependencies [[`71669d7`](https://github.com/livekit/agents-js/commit/71669d7ea707693fb27162f4f079ef1e6dee7c9f), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`6a792a8`](https://github.com/livekit/agents-js/commit/6a792a855154610fee263de336c0a890e25f7332), [`bd78ca6`](https://github.com/livekit/agents-js/commit/bd78ca6f2883367fcfd838022feb7c3a56115bd5), [`649a0fd`](https://github.com/livekit/agents-js/commit/649a0fd06a02f22f2d1e78c7f8f2245edd029466), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`4e09f9f`](https://github.com/livekit/agents-js/commit/4e09f9f30e1ad728f3430340769345c140f4f08f), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`e70edf1`](https://github.com/livekit/agents-js/commit/e70edf17ff5d71d5796be0e221a1b078258559a0), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`87f16a7`](https://github.com/livekit/agents-js/commit/87f16a77480677399696d613156e757f81555299), [`a732639`](https://github.com/livekit/agents-js/commit/a73263981680aed952276a6bafd08326900379f8), [`c83eadf`](https://github.com/livekit/agents-js/commit/c83eadfe9010ff5096ac5908ecbb79bf4a6eb0c6), [`acef7b9`](https://github.com/livekit/agents-js/commit/acef7b9820b770c3f29b86007136e11b66c95f45), [`6769e16`](https://github.com/livekit/agents-js/commit/6769e1602b176e0d922984dd6fa304ff06e46a5e), [`6300203`](https://github.com/livekit/agents-js/commit/63002038388d3dbd91a788b215df9abe34b7f502), [`89a5cde`](https://github.com/livekit/agents-js/commit/89a5cdeacd28304ca3b673da77533469ac571d2c), [`b78ac16`](https://github.com/livekit/agents-js/commit/b78ac16200690ab6cfc8f8f9c4bc0c29138c36d8), [`33ad19e`](https://github.com/livekit/agents-js/commit/33ad19ec3fdc384c73b701b69391520aee0fb0b7), [`1178dff`](https://github.com/livekit/agents-js/commit/1178dffb099782ed37a419e73bfcaca180ef10fa), [`5f0e9fc`](https://github.com/livekit/agents-js/commit/5f0e9fc58f7224a24f8caa2970040cc74bf1d47d), [`a423bf3`](https://github.com/livekit/agents-js/commit/a423bf3f8f46e41c2abac18e22f9644bf77db2d2)]:
  - @livekit/agents@1.10.0

## 1.9.5

### Patch Changes

- feat(agents): add sampleRate option to OpenAI.TTS - [#2448](https://github.com/livekit/agents-js/pull/2448) ([@BlueskyFR](https://github.com/BlueskyFR))

- Updated dependencies [[`9ef420f`](https://github.com/livekit/agents-js/commit/9ef420f11bfd486c9c0ac65266924f55b2965e4b), [`f03a68e`](https://github.com/livekit/agents-js/commit/f03a68ef2bcfede42163b1d76aa7c31dc9496eca), [`3abfd22`](https://github.com/livekit/agents-js/commit/3abfd22045a83ca407f6784be1fc5059c6810bf9), [`a2c220f`](https://github.com/livekit/agents-js/commit/a2c220fc910d1080904774c16d12f8e6df9ef240), [`e3c31ff`](https://github.com/livekit/agents-js/commit/e3c31ff5fb7599b753c69e01e4db860ae15ec254), [`d3dd8c1`](https://github.com/livekit/agents-js/commit/d3dd8c119a26af6ef6b227b527273a48950437e0), [`3d35950`](https://github.com/livekit/agents-js/commit/3d35950a173a1d30276c80f3cb131796f52febd5), [`41a4f94`](https://github.com/livekit/agents-js/commit/41a4f94ebb43bffc064ed415d11e7cdba1be062f)]:
  - @livekit/agents@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`f6a9c65`](https://github.com/livekit/agents-js/commit/f6a9c65072d47455b71a6e82e364aee904902c97), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`0b9cab4`](https://github.com/livekit/agents-js/commit/0b9cab4f0eb7c68088d7ff329edcbd94b1b86dd8), [`b146170`](https://github.com/livekit/agents-js/commit/b14617071c691a15cd77421efd1f263c287503a2), [`fdfb565`](https://github.com/livekit/agents-js/commit/fdfb56537356c8924fbee5d32916a270e122e3c8), [`b05dc11`](https://github.com/livekit/agents-js/commit/b05dc11a72cfac080aae8f197105fbb7e3897351), [`1098fd8`](https://github.com/livekit/agents-js/commit/1098fd8ee2a8e4b0aec6ed02863ff1c42b94b105), [`67e3dd5`](https://github.com/livekit/agents-js/commit/67e3dd5bf8f4ce96ff88da1e2161ddb722be0fe3), [`d2e7d6b`](https://github.com/livekit/agents-js/commit/d2e7d6bbc05f0f70590809b36850f4b9bf4114a8), [`6b81019`](https://github.com/livekit/agents-js/commit/6b81019447f7fd9e96227054ae1157de137858b2), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`2e80241`](https://github.com/livekit/agents-js/commit/2e80241ffd57df30cf877f4497022a842e4f5332), [`767c7cb`](https://github.com/livekit/agents-js/commit/767c7cba771b7adc468bf8b59726c4b46086ff81), [`a686b06`](https://github.com/livekit/agents-js/commit/a686b066e18f4aed6e642743a8af36290b141039), [`095649c`](https://github.com/livekit/agents-js/commit/095649cbd2c30182080b5f6986835b779b39f3c2), [`e3babc6`](https://github.com/livekit/agents-js/commit/e3babc6c41096521931020ad5435b703d19c86c7), [`4b607c8`](https://github.com/livekit/agents-js/commit/4b607c8e2aa9f1f480b8f3a769ef1cafe8af0940), [`4705ed8`](https://github.com/livekit/agents-js/commit/4705ed8f34351e20f787f78225c50b0da77d6a02), [`df96ee8`](https://github.com/livekit/agents-js/commit/df96ee878e5fdc84071440edbc99aa07de4398ab), [`dae2ef2`](https://github.com/livekit/agents-js/commit/dae2ef22c677e250191f1086b6685af90a7725ee), [`96cc921`](https://github.com/livekit/agents-js/commit/96cc921efc57d05c25db68934e418b5fc38eb40c)]:
  - @livekit/agents@1.9.4

## 1.9.3

### Patch Changes

- Remember GPT-Live input mute state and restore it after reconnecting. - [#2675](https://github.com/livekit/agents-js/pull/2675) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Run realtime and full-duplex voice models through LiveKit Inference: `inference.RealtimeModel` for OpenAI Realtime, Gemini Live, and Grok Voice, and `inference.DuplexModel` (or `llm: 'openai/gpt-live-1'`) for OpenAI GPT-Live. The OpenAI Realtime and GPT-Live clients move into agents core; `openai.realtime.RealtimeModel` and `openai.realtime.GPTLiveModel` keep working with direct OpenAI credentials. Gemini 3.x `generateReply` instructions are sent as a wrapped user turn instead of a trailing model turn the model continued. `GrokRealtimeModels` replaces `grok-voice-think-fast-2.0` with `grok-voice-3.0` and `grok-voice-latest`. OpenAI Realtime sessions now retry a refused or failed WebSocket handshake instead of crashing or ending the session, resample and downmix input that isn't 24 kHz mono, and keep a committed turn's trailing audio out of the next turn. - [#2532](https://github.com/livekit/agents-js/pull/2532) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`6f29065`](https://github.com/livekit/agents-js/commit/6f290656d1c8008fd56d2cdfce5307d8830c771c), [`86b27fd`](https://github.com/livekit/agents-js/commit/86b27fd5a586fcfe15b431e79a59d2322b63dd13), [`5c63848`](https://github.com/livekit/agents-js/commit/5c6384841f46790cae78052d782fbcb08d8d1707), [`a98e389`](https://github.com/livekit/agents-js/commit/a98e389923422b7a4cba24eb16fdd6791c0c6cc6), [`21d2456`](https://github.com/livekit/agents-js/commit/21d245648d7c73ab3af7c4635024a2247de87d35), [`0cd613a`](https://github.com/livekit/agents-js/commit/0cd613ab064d3e3e6296059000cfc6975c5ab7f4), [`540837b`](https://github.com/livekit/agents-js/commit/540837b7e1194c09aeaef53fc95b9e224add2b75), [`edc9275`](https://github.com/livekit/agents-js/commit/edc92751fabe84f68307d0582bedf3f7b3e7e122), [`dcd8879`](https://github.com/livekit/agents-js/commit/dcd88795f714325cd01e0b7dc61252fd35827e54), [`bae7759`](https://github.com/livekit/agents-js/commit/bae775993e1517918cdf8b04bdbc068bee1ee578), [`c433a25`](https://github.com/livekit/agents-js/commit/c433a259309ea5e3d6004ae461e41cba43145b37), [`212a7b0`](https://github.com/livekit/agents-js/commit/212a7b0aa838d55d2f6adb75dbd4f14d02598bf5), [`3de8f13`](https://github.com/livekit/agents-js/commit/3de8f13b9ce2638261a2400846cff738f575e787), [`8ba33de`](https://github.com/livekit/agents-js/commit/8ba33deddeaa586f89a0f943fb1593fd925f6024), [`9ebffb7`](https://github.com/livekit/agents-js/commit/9ebffb79fc7d4c1092951d243a990c45352408fc), [`b6928f1`](https://github.com/livekit/agents-js/commit/b6928f158518d7db23bbe1647af426ab0eaf65e0)]:
  - @livekit/agents@1.9.3

## 1.9.2

### Patch Changes

- Add `qwen-3.8-27b` to the supported Cerebras chat models. - [#2684](https://github.com/livekit/agents-js/pull/2684) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Replay function calls, outputs, and unconfirmed chat context events after realtime reconnects. - [#2634](https://github.com/livekit/agents-js/pull/2634) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Add GPT-5.6 models to the OpenAI plugin and inference model registries. - [#2624](https://github.com/livekit/agents-js/pull/2624) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Propagate STT connection and provider failures through API error recovery. Release failed connections' audio readers before reconnecting, preserve error types when retries are exhausted, and clean up Azure recognition startup failures. Keep provider error payloads in redactable log fields and release unused OpenAI streams. - [#2619](https://github.com/livekit/agents-js/pull/2619) ([@chenghao-mou](https://github.com/chenghao-mou))

- Updated dependencies [[`6983459`](https://github.com/livekit/agents-js/commit/6983459517ccd4434c319375f3e2897d76d82e91), [`df97b86`](https://github.com/livekit/agents-js/commit/df97b867b3b16efbd348584c818cefc5536ef21a), [`361df82`](https://github.com/livekit/agents-js/commit/361df823ccc8bb00cafe682cfb46dcd7daf948ae), [`52e3a04`](https://github.com/livekit/agents-js/commit/52e3a04a12397e34cdd17f93b4cdece648769540), [`efd0f85`](https://github.com/livekit/agents-js/commit/efd0f851e0a13f52ee5ae8b7e617abc48ddc19b9), [`2c4d8c7`](https://github.com/livekit/agents-js/commit/2c4d8c7c3b8843a10086a0c351e79d641fe88eff), [`a3cd25b`](https://github.com/livekit/agents-js/commit/a3cd25bea26bf582796ada893fad8b47aaed6c89), [`f2d9487`](https://github.com/livekit/agents-js/commit/f2d9487b9c032b0183492f821644ea936a5385fb), [`7ca0d8c`](https://github.com/livekit/agents-js/commit/7ca0d8c5405a7b4d89cdb285dc87c882dd5292bf), [`ce9e830`](https://github.com/livekit/agents-js/commit/ce9e830305bf07b571c2c6f12884e0ab7100b52d), [`11e204f`](https://github.com/livekit/agents-js/commit/11e204f0eea5e5f057c1b10af27424c9b0cd87b8), [`573a31e`](https://github.com/livekit/agents-js/commit/573a31eed7389eada05c72a855a1da678333d215), [`7ca0d8c`](https://github.com/livekit/agents-js/commit/7ca0d8c5405a7b4d89cdb285dc87c882dd5292bf), [`0022fce`](https://github.com/livekit/agents-js/commit/0022fce99b7f879a8c14b5a2b6aaa7400df215c5)]:
  - @livekit/agents@1.9.2

## 1.9.1

### Patch Changes

- fix(plugin-openai): preserve realtime base URL query params. - [#1657](https://github.com/livekit/agents-js/pull/1657) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`3b086bc`](https://github.com/livekit/agents-js/commit/3b086bc19a403cd1d622f8e458c744ad69fb48a5), [`72898e1`](https://github.com/livekit/agents-js/commit/72898e1e583874860b5a1d8d241195ecf8d99d54), [`f6ea8df`](https://github.com/livekit/agents-js/commit/f6ea8df234c9f4a992e67908f3f100c956a9acc0), [`7e23bc5`](https://github.com/livekit/agents-js/commit/7e23bc56364cdd411163e31fc0b74bafc75851c3), [`3a8b621`](https://github.com/livekit/agents-js/commit/3a8b6210cb0175c79d410afae5fe0bba0c19c08d), [`c9e1f26`](https://github.com/livekit/agents-js/commit/c9e1f26172681190257e8e01b86c7fe90e4e15dd), [`f6f9e7a`](https://github.com/livekit/agents-js/commit/f6f9e7ad1614d22c21b935ee4101a727eea1b145), [`d3a0abe`](https://github.com/livekit/agents-js/commit/d3a0abead85e7d9db79c355b345c515eb6aa42fe), [`21aa476`](https://github.com/livekit/agents-js/commit/21aa4763f2b89506fb1e56f6879b23e41a5bcfa6), [`38f65f8`](https://github.com/livekit/agents-js/commit/38f65f8a4c790f0bc4b62b1aba407cf1f95a2360), [`646f0bc`](https://github.com/livekit/agents-js/commit/646f0bc70f4a55d9b282dde8b25ebfb5be818fb7), [`1244049`](https://github.com/livekit/agents-js/commit/1244049976d3caea04debef32ad72e4785f20d99), [`1244049`](https://github.com/livekit/agents-js/commit/1244049976d3caea04debef32ad72e4785f20d99), [`1fc4290`](https://github.com/livekit/agents-js/commit/1fc429084d063d7b7fd4f61eec0df3378b066777), [`5287be1`](https://github.com/livekit/agents-js/commit/5287be114b12fb16f0a3eb6ccca4173e6e3eb219), [`d650cc0`](https://github.com/livekit/agents-js/commit/d650cc025c6322e0bc822a9ab6cace9d1fa29648), [`f089dc5`](https://github.com/livekit/agents-js/commit/f089dc52967ccab3f70db449dddc52af664dea61), [`40bf9b1`](https://github.com/livekit/agents-js/commit/40bf9b13f3b71fe50076f53609aa63af449737b4), [`1244049`](https://github.com/livekit/agents-js/commit/1244049976d3caea04debef32ad72e4785f20d99), [`b7ad990`](https://github.com/livekit/agents-js/commit/b7ad990c5faa424b31697bd2e868232f81f2bdf5), [`7ab8bd8`](https://github.com/livekit/agents-js/commit/7ab8bd801bc78d3c88c8b50904f1d90e81d976b8), [`b7ad990`](https://github.com/livekit/agents-js/commit/b7ad990c5faa424b31697bd2e868232f81f2bdf5), [`546dc33`](https://github.com/livekit/agents-js/commit/546dc3330d2543a61f3291b60e72e881d4b1e4b4), [`5481379`](https://github.com/livekit/agents-js/commit/5481379b435119aba4ae00779ce6f3c2e2e39977)]:
  - @livekit/agents@1.9.1

## 1.9.0

### Patch Changes

- Continue a GPT-Live response only once every backend function call in the session is answered, instead of only the calls of the one response the plugin tracked per delegation. A continuation sent while another call is still open is refused with function_call_outputs_required, after which the backend never answers again. - [#2495](https://github.com/livekit/agents-js/pull/2495) ([@longcw](https://github.com/longcw))

- Updated dependencies [[`d074b68`](https://github.com/livekit/agents-js/commit/d074b68b0fcb0f96768b425f27167a3c6ea2e5cd), [`3b068a5`](https://github.com/livekit/agents-js/commit/3b068a5679eae29ed114dfc7caa114dd9145accc), [`78dde70`](https://github.com/livekit/agents-js/commit/78dde705069bf38a3e9abcc6561c7163911b0ae7), [`931a217`](https://github.com/livekit/agents-js/commit/931a217014cd9425130d6580cc4cec2c44de96dc), [`c82fd8c`](https://github.com/livekit/agents-js/commit/c82fd8ca4046d3d03d235007953c17c19d9d766a)]:
  - @livekit/agents@1.9.0

## 1.8.1

### Patch Changes

- Add the GPT-Live full-duplex voice plugin with Responses and client delegation. - [#2474](https://github.com/livekit/agents-js/pull/2474) ([@chenghao-mou](https://github.com/chenghao-mou))

- Updated dependencies [[`d92443a`](https://github.com/livekit/agents-js/commit/d92443a80be4db735e72d845129d4f99c7186374), [`679d044`](https://github.com/livekit/agents-js/commit/679d044a80c6e916f203f392098eaeb0549bb95d), [`b11b7b4`](https://github.com/livekit/agents-js/commit/b11b7b4d0d734082b3d2d21a447b0b093b4482fc), [`63d46a0`](https://github.com/livekit/agents-js/commit/63d46a03f1958cc9bec647a71b95517202ae2447), [`42ec937`](https://github.com/livekit/agents-js/commit/42ec937ca1882f1e826e8532dbb33e7623bfa9df), [`1f9f63a`](https://github.com/livekit/agents-js/commit/1f9f63ab737d59d31e5adb353bf56d835a102298), [`6b44bca`](https://github.com/livekit/agents-js/commit/6b44bcac254dcebb826d8cbeade4aae64d041b5f), [`2b93dbe`](https://github.com/livekit/agents-js/commit/2b93dbe8a4653f9bde0a2cf046a3c4ba64da39db), [`ced62f2`](https://github.com/livekit/agents-js/commit/ced62f2c7ad94dd87fb00b5752415c3cf95b2d2c), [`8ef21bf`](https://github.com/livekit/agents-js/commit/8ef21bf1e40a362b6d30b817e20500125859e23b), [`c69a50a`](https://github.com/livekit/agents-js/commit/c69a50a3542f99e4b7a62a36a70bf9eacd7b4b73), [`01094a6`](https://github.com/livekit/agents-js/commit/01094a691117a6d3d18954697bd52607211fcf5a), [`b4cadac`](https://github.com/livekit/agents-js/commit/b4cadacc6aa577a1aa0b017f8831e9ff0e2cb863)]:
  - @livekit/agents@1.8.1

## 1.8.0

### Patch Changes

- Ignore session metadata when syncing the OpenAI Realtime chat context. - [#2368](https://github.com/livekit/agents-js/pull/2368) ([@chenghao-mou](https://github.com/chenghao-mou))

- Handle incomplete OpenAI Responses events as terminal, non-retryable provider errors. - [#2364](https://github.com/livekit/agents-js/pull/2364) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`38243d9`](https://github.com/livekit/agents-js/commit/38243d90464519808ce7ce021642d2837c69a923), [`ba4a502`](https://github.com/livekit/agents-js/commit/ba4a5027df32c413e45966f353ece17eeb3d8d0c), [`30dbde5`](https://github.com/livekit/agents-js/commit/30dbde5f67204af045c989ed3a6f03c73e854234), [`0d9e641`](https://github.com/livekit/agents-js/commit/0d9e6416674c38cbf7737f20312bd37c867fa54d), [`af46117`](https://github.com/livekit/agents-js/commit/af4611720949cb124dad0ee6bcba010120fd3083), [`080db3e`](https://github.com/livekit/agents-js/commit/080db3e5a0ac13de00d30e4dd11ff4b2ae5fbd90), [`a001e13`](https://github.com/livekit/agents-js/commit/a001e13fa679f93060e06552a4e349e638207231), [`66bffa7`](https://github.com/livekit/agents-js/commit/66bffa7ec0f0d1ae653138c3b0ce2c7f9642e69f), [`4e405c4`](https://github.com/livekit/agents-js/commit/4e405c4470965e808d69604aff29d425bcbf465d), [`41bde92`](https://github.com/livekit/agents-js/commit/41bde92f00216d4d906b814c8962cb5ec59d595a), [`c5a205b`](https://github.com/livekit/agents-js/commit/c5a205b854e8224f8ab71373cf51bf100bcfe2a1), [`128f3f6`](https://github.com/livekit/agents-js/commit/128f3f6a230616e960325b112067861ce1f1a17f), [`5d0304a`](https://github.com/livekit/agents-js/commit/5d0304aae8e159b4c6b015f5e8fb3a80e58bf56b), [`cf73c13`](https://github.com/livekit/agents-js/commit/cf73c13d6c6837bf9afa9537d050293f7739bc6b), [`3ddd35e`](https://github.com/livekit/agents-js/commit/3ddd35ee1f0c4f2a502bc2ab95d9e5800e8f852a), [`316610c`](https://github.com/livekit/agents-js/commit/316610cbeb25815cb54cee6aeb21ef24f3f08e1a), [`ac882c0`](https://github.com/livekit/agents-js/commit/ac882c0ca2dcc7cdb39994a5443a82bc01dd3732), [`bb16578`](https://github.com/livekit/agents-js/commit/bb16578a0ee17a16a508fe05d162aad4bbac750b), [`2895612`](https://github.com/livekit/agents-js/commit/28956128d8bcb8c8fac8d53dbd1afcf3e114fa6e)]:
  - @livekit/agents@1.8.0

## 1.7.1

### Patch Changes

- Updated dependencies [[`d5ee95f`](https://github.com/livekit/agents-js/commit/d5ee95fec5707c3ff6cb79805d036388597628c9), [`87a6458`](https://github.com/livekit/agents-js/commit/87a64584b75c04a7a39e6c0ee65c9eca12eb1860), [`480fd99`](https://github.com/livekit/agents-js/commit/480fd99ad1ec6a839f986b19c437969f894bbd8d), [`ea4d5b0`](https://github.com/livekit/agents-js/commit/ea4d5b0f96dffb869fd26ae80e1fc075c154e19f), [`3790deb`](https://github.com/livekit/agents-js/commit/3790deb75c10754d84649f8e1772129fab2463af), [`8c0a96a`](https://github.com/livekit/agents-js/commit/8c0a96ac8a53dc6188cbed6da0172dac50265a0d), [`ed95f82`](https://github.com/livekit/agents-js/commit/ed95f820b3c2063d956447acdc91539537a5a563), [`a0cfa2f`](https://github.com/livekit/agents-js/commit/a0cfa2fb220a2db20ed4783135ccaef97db31541), [`7646117`](https://github.com/livekit/agents-js/commit/7646117a61c9ac5fcaabf286203f952dc18483be), [`461ccf7`](https://github.com/livekit/agents-js/commit/461ccf7b8c7187cf644fc809e020c4aae635758b), [`8c88e3b`](https://github.com/livekit/agents-js/commit/8c88e3b3acb3ab32dc2d7b19073379f726704015), [`94b4800`](https://github.com/livekit/agents-js/commit/94b48004d0a98cc4d00288dea8ae183807d92fa0), [`83c8d39`](https://github.com/livekit/agents-js/commit/83c8d39221fd540b996d1ebd450db28c4aa5c111), [`0da1e11`](https://github.com/livekit/agents-js/commit/0da1e1165e8afa82f5993a22dbac17efadce6187), [`57aa345`](https://github.com/livekit/agents-js/commit/57aa34556a255ed0166366813d5f022b4eae4f94), [`e53106c`](https://github.com/livekit/agents-js/commit/e53106c2b5ff7cf1fa66854a4c61ff9d464406a3), [`8c88e3b`](https://github.com/livekit/agents-js/commit/8c88e3b3acb3ab32dc2d7b19073379f726704015)]:
  - @livekit/agents@1.7.1

## 1.7.0

### Patch Changes

- Updated dependencies [[`ef7159c`](https://github.com/livekit/agents-js/commit/ef7159c5e8799824d14935f08b8c0681dfdfaabf), [`da27ec3`](https://github.com/livekit/agents-js/commit/da27ec30e72df930cb48da1f036d6fc4f8a2e2bf), [`6cd0864`](https://github.com/livekit/agents-js/commit/6cd0864f9c2ba95f3b30c2dfa9f3c2596ebded5d), [`b0ef4dd`](https://github.com/livekit/agents-js/commit/b0ef4dde6f2eac035ada04fbf04871330ce67c06), [`94319c6`](https://github.com/livekit/agents-js/commit/94319c68f49b88c1d8be392decf960ad15350826), [`e6be29b`](https://github.com/livekit/agents-js/commit/e6be29b036b9e2423324dfc6561024fa10ebd5d1), [`6e328e8`](https://github.com/livekit/agents-js/commit/6e328e838274c1d0b5bfa885697ae5a73bb6a884), [`39c7b62`](https://github.com/livekit/agents-js/commit/39c7b622d10ccb78f58ee2d2417f0eb335c7b1c9), [`9ad3233`](https://github.com/livekit/agents-js/commit/9ad3233413b864b23c20c77644220716c5528482), [`d753177`](https://github.com/livekit/agents-js/commit/d75317730c88a8d01196804690f5ada8c844be38)]:
  - @livekit/agents@1.7.0

## 1.6.4

### Patch Changes

- Updated dependencies [[`b4d35f0`](https://github.com/livekit/agents-js/commit/b4d35f0306c0b39c8b9639d0c484ae4eaf7b75f5), [`e2f34e4`](https://github.com/livekit/agents-js/commit/e2f34e475fcdea280686a11dc3537451ec32d958), [`5f58bb6`](https://github.com/livekit/agents-js/commit/5f58bb64118f5476a03f642b0531895af0b05770)]:
  - @livekit/agents@1.6.4

## 1.6.3

### Patch Changes

- Support context hints and code-switched language lists in OpenAI STT. - [#2233](https://github.com/livekit/agents-js/pull/2233) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- fix(openai): delete the realtime item instead of truncating it when no audio played - [#1903](https://github.com/livekit/agents-js/pull/1903) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- fix(openai): keep a Responses stream retryable until it emits generation - [#2219](https://github.com/livekit/agents-js/pull/2219) ([@u9g](https://github.com/u9g))

  `retryable` was cleared by every event the HTTP stream processed, including events that
  emit no chunk at all. `response.created` opens every stream, so a Responses request went
  unretryable from its first event regardless of provider — a mid-stream stall then failed
  the turn outright with nothing generated and nothing for a retry to duplicate. The
  WebSocket path had the mirror defect: it never cleared `retryable`, so a socket dropping
  after text had already streamed retried and regenerated it.

  Both paths now clear `retryable` on text or a tool call, the output a retry would actually
  repeat. The phase marker and the usage-bearing completion event are not.

- Update the Cerebras model catalog and default to currently available models. - [#2193](https://github.com/livekit/agents-js/pull/2193) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Emit one final xAI user transcript per turn and settle rejected realtime chat context updates. - [#2238](https://github.com/livekit/agents-js/pull/2238) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`127b100`](https://github.com/livekit/agents-js/commit/127b10037ad405f89ba423c8f6b425106272021b), [`5ed9d72`](https://github.com/livekit/agents-js/commit/5ed9d7289f7ae73976378c21d3b1c7c4627f08d1), [`7e9f46e`](https://github.com/livekit/agents-js/commit/7e9f46ef021700279db1c16ef652354239ffec92), [`4b35349`](https://github.com/livekit/agents-js/commit/4b353492f903c4bce34c917ec27ec4750ece122d), [`ce2d287`](https://github.com/livekit/agents-js/commit/ce2d28778b7105848beed7e57b0c5384ca4c30cf), [`98831f7`](https://github.com/livekit/agents-js/commit/98831f71d5dbdb94c9722e87aaa5ab07ba2a3525), [`ce2d287`](https://github.com/livekit/agents-js/commit/ce2d28778b7105848beed7e57b0c5384ca4c30cf), [`ce2d287`](https://github.com/livekit/agents-js/commit/ce2d28778b7105848beed7e57b0c5384ca4c30cf), [`57e017d`](https://github.com/livekit/agents-js/commit/57e017d3838656679caf0fff22229ca54afcd132), [`7e36727`](https://github.com/livekit/agents-js/commit/7e367279cb62c608e25b844a1dc16914583310a1), [`355718b`](https://github.com/livekit/agents-js/commit/355718be277e1138b63013577aabebc1e8043728), [`ed706fa`](https://github.com/livekit/agents-js/commit/ed706fa3fe69bc5289fe2d73c536d567fab3ad2d), [`5c8cd1e`](https://github.com/livekit/agents-js/commit/5c8cd1e76d39186ef23674e0bcc621bc9c143b27), [`ce2d287`](https://github.com/livekit/agents-js/commit/ce2d28778b7105848beed7e57b0c5384ca4c30cf), [`b16f198`](https://github.com/livekit/agents-js/commit/b16f1984dc58b2117050647f51d0a1ad654d6504), [`54edf88`](https://github.com/livekit/agents-js/commit/54edf88dd173c825eb6ced25170e950c9d7845d6), [`4c08ddb`](https://github.com/livekit/agents-js/commit/4c08ddbcbc7e230f00512606fb00b53206e6b76b), [`4d46bcf`](https://github.com/livekit/agents-js/commit/4d46bcfd4a555e2a42abb1c9ee7cd2e44a666641), [`15932fa`](https://github.com/livekit/agents-js/commit/15932fa403d98ca4e93bef8bd453b83e5e453c0c)]:
  - @livekit/agents@1.6.3

## 1.6.2

### Patch Changes

- Prewarm LLM provider connections before the first inference request. - [#2106](https://github.com/livekit/agents-js/pull/2106) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`8159eb0`](https://github.com/livekit/agents-js/commit/8159eb0bf95f7abf392aaf4ba0ee202e212f341b), [`762d856`](https://github.com/livekit/agents-js/commit/762d856480ed8cc26b98c80f97c4f1f5f95b825f), [`5700974`](https://github.com/livekit/agents-js/commit/5700974609de1bfabe2481e8462590e25fc92cf5), [`20e4fb9`](https://github.com/livekit/agents-js/commit/20e4fb9ef5710b34a24bb3fa505334d753d82a5a), [`569ba7d`](https://github.com/livekit/agents-js/commit/569ba7d9767ba0bf8a1bbdc851243fd7ef0ec633), [`8260fa1`](https://github.com/livekit/agents-js/commit/8260fa1ee4ea1ec3b111e87475aa89f49ec4dadf), [`ab0875a`](https://github.com/livekit/agents-js/commit/ab0875a82261d851384c236f6f22ecf62c30ac03), [`d96cd05`](https://github.com/livekit/agents-js/commit/d96cd050c1603bdf43816ec368e6f8d384cccc03)]:
  - @livekit/agents@1.6.2

## 1.6.1

### Patch Changes

- Updated dependencies [[`5010952`](https://github.com/livekit/agents-js/commit/5010952de1bae7b66c72981966f79f450dc8fc8c), [`db3263b`](https://github.com/livekit/agents-js/commit/db3263b47e940760570548c8cae76f83bb1b621e), [`37eda82`](https://github.com/livekit/agents-js/commit/37eda821631e44e182dbc4331df68715d471c3f0), [`6b6ba2b`](https://github.com/livekit/agents-js/commit/6b6ba2b8a11bf96ab48950edbb633127620f7f5a), [`67620fb`](https://github.com/livekit/agents-js/commit/67620fb963310fb26cef0f2d862023c705fd93f0), [`fd46904`](https://github.com/livekit/agents-js/commit/fd46904eeb91817dce99680876c50162573028cb), [`d4edb58`](https://github.com/livekit/agents-js/commit/d4edb58c1f7dc1636f516ef7d379da3a473d97b4), [`2446c9e`](https://github.com/livekit/agents-js/commit/2446c9e2a38f4595dfb3c474be36294bb09cd3db), [`262a602`](https://github.com/livekit/agents-js/commit/262a602e2452e946ad3c79212ac7412de5cdb704), [`d5d8d04`](https://github.com/livekit/agents-js/commit/d5d8d0487d2e99f49a1b56ab6b9e82b481491955), [`0daf8d6`](https://github.com/livekit/agents-js/commit/0daf8d61d92bfba5267d76a3871e7634a9111648), [`9d38c3e`](https://github.com/livekit/agents-js/commit/9d38c3ed8e6add6c8cfabb7c17a178e882db79b1), [`238a58c`](https://github.com/livekit/agents-js/commit/238a58c6bedbcea041676c2dfd6e72be1e3ac912), [`f7e9c0c`](https://github.com/livekit/agents-js/commit/f7e9c0c5295381051a7a50401383d975b3ce22b8), [`16c30ca`](https://github.com/livekit/agents-js/commit/16c30caec4a1d5b61ba8358fa69f81dea84915c1)]:
  - @livekit/agents@1.6.1

## 1.6.0

### Patch Changes

- Do not drop realtime replies when the pre-reply chat context update times out. - [#2083](https://github.com/livekit/agents-js/pull/2083) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`83d75e3`](https://github.com/livekit/agents-js/commit/83d75e34d8837029afdbef12e0c4fda5b8b2c3a0), [`818db99`](https://github.com/livekit/agents-js/commit/818db99b394cecd50dc8cffd1dd25a899eff9eb9), [`c4705a7`](https://github.com/livekit/agents-js/commit/c4705a7579f40573a3460976616ba5b0a66e5108), [`54ee51c`](https://github.com/livekit/agents-js/commit/54ee51c99ba5d2c4a9ad9d6389fe34de2c47d92f), [`1be8bef`](https://github.com/livekit/agents-js/commit/1be8bef5f01874d4f880ab01ee21a1171477bb5e), [`a30c5c3`](https://github.com/livekit/agents-js/commit/a30c5c3f421566f4a784696ac5c682c9521033c8), [`7d5a572`](https://github.com/livekit/agents-js/commit/7d5a572393623b9bfd9e472069c6d69fdbf6a017), [`6eca049`](https://github.com/livekit/agents-js/commit/6eca0499fe637ae33078508ad9f0c03bccf1cddb), [`7b6c9f7`](https://github.com/livekit/agents-js/commit/7b6c9f7172097adae850fd436980e5aa6e41ec70), [`03f381c`](https://github.com/livekit/agents-js/commit/03f381c6e4f408ebdb696de3622c88a90b9b56d6), [`78af6b6`](https://github.com/livekit/agents-js/commit/78af6b647e012aa895b2b85bbf50e1703dd50832), [`38490e5`](https://github.com/livekit/agents-js/commit/38490e587edbd92241c2000275f5a0b02fd8f600)]:
  - @livekit/agents@1.6.0

## 1.5.5

### Patch Changes

- Add raw chat message text access and strip LiveKit expression markup from assistant text content. - [#2087](https://github.com/livekit/agents-js/pull/2087) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`8d0f5ae`](https://github.com/livekit/agents-js/commit/8d0f5ae72ff15ab245e77ec466f2fe746dd2d151), [`82d93d0`](https://github.com/livekit/agents-js/commit/82d93d02914a81f216e22c10eb9a28e79885416a), [`4c718be`](https://github.com/livekit/agents-js/commit/4c718be49cf5b83f3c0e55ce8ef654bf5eb047d1), [`687ddf7`](https://github.com/livekit/agents-js/commit/687ddf7703401ab59d99c008bafb6c529dfcf6f6), [`3346ff1`](https://github.com/livekit/agents-js/commit/3346ff16e2a09b223286794a5e0d1e1b2b6d8758), [`71a19e0`](https://github.com/livekit/agents-js/commit/71a19e0a7bfb6035d4ab9f797cfc5fe69fda1ab2), [`f4190ec`](https://github.com/livekit/agents-js/commit/f4190ec583e224e0942e2a594b6a332846f84ac7)]:
  - @livekit/agents@1.5.5

## 1.5.4

### Patch Changes

- Updated dependencies [[`41411c8`](https://github.com/livekit/agents-js/commit/41411c8d61712297b5b89320f93782dda0d3274b), [`3750be5`](https://github.com/livekit/agents-js/commit/3750be58e037c8a209e80ee86b467f8ee1237c2f), [`0f1e7ca`](https://github.com/livekit/agents-js/commit/0f1e7ca9dccf7028c9c5441fe2f7294c22375c25), [`f7eaf9c`](https://github.com/livekit/agents-js/commit/f7eaf9c46344e8dc6cbf459bb5757ec860d5f087), [`1e111d7`](https://github.com/livekit/agents-js/commit/1e111d73800482bab71c4509a56e2e24e8fe2271), [`5724826`](https://github.com/livekit/agents-js/commit/5724826141fc8e69cb66afc65121183c41c5623a), [`65aa60f`](https://github.com/livekit/agents-js/commit/65aa60fadc9676af9585ab2df427ba19690c89d1), [`d34130f`](https://github.com/livekit/agents-js/commit/d34130ff3f5c70bd30165dd93dc245693e918184)]:
  - @livekit/agents@1.5.4

## 1.5.3

### Patch Changes

- Stop OpenAI realtime sessions from reconnecting forever after fatal server errors. - [#2031](https://github.com/livekit/agents-js/pull/2031) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Include OpenAI model names on Responses WebSocket URLs for gateway endpoints. - [#2032](https://github.com/livekit/agents-js/pull/2032) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`3c19945`](https://github.com/livekit/agents-js/commit/3c1994531efc43975fec30d29289b06abdd6b14f), [`7db92dd`](https://github.com/livekit/agents-js/commit/7db92dd9808c7df5aeb7d06286496a31f49674ba), [`b9d8e95`](https://github.com/livekit/agents-js/commit/b9d8e95b3dbe62cf21e66e345495acb6d8dd768b), [`bad25fd`](https://github.com/livekit/agents-js/commit/bad25fd1dba0e6676fc1153a443dc6acde82626d), [`206e884`](https://github.com/livekit/agents-js/commit/206e884914f8beb658235351bf1c6a20b98d3ac6), [`16ac15e`](https://github.com/livekit/agents-js/commit/16ac15ecbeebe0e3d9e21edf4a29bdb90c969b33), [`6300c1c`](https://github.com/livekit/agents-js/commit/6300c1c9242690589866c6767238aa0c31f3ad30), [`dfd6654`](https://github.com/livekit/agents-js/commit/dfd66540e1e7eb00f8c0b0bfc830e9eeaf0f33ed), [`97c5aa2`](https://github.com/livekit/agents-js/commit/97c5aa23a73eb48e128300f8f58d3c9a79db4be1), [`13a191c`](https://github.com/livekit/agents-js/commit/13a191c71088bdd9d4db112f9b57976c1530753f), [`508236a`](https://github.com/livekit/agents-js/commit/508236a77d5b3dd97b93c3b47030f5852dcdd5fe), [`2312eed`](https://github.com/livekit/agents-js/commit/2312eedf02dceaed0ef8554f545c2a5acd720121)]:
  - @livekit/agents@1.5.3

## 1.5.2

### Patch Changes

- Handle top-level `code` and `param` fields on OpenAI Responses WebSocket error frames so request-validation errors surface cleanly and error-code routing (e.g. retry on `previous_response_not_found`) works for top-level codes. - [#2024](https://github.com/livekit/agents-js/pull/2024) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies []:
  - @livekit/agents@1.5.2

## 1.5.1

### Patch Changes

- Change the default voice in `RealtimeModel.withAzure` from `alloy` to `marin`, matching the `RealtimeModel` constructor and the Python plugin. - [#2002](https://github.com/livekit/agents-js/pull/2002) ([@u9g](https://github.com/u9g))

- Disable OpenAI SDK retries for LiveKit inference and OpenAI SDK-based plugin requests. - [#1981](https://github.com/livekit/agents-js/pull/1981) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Emit OpenAI realtime STT start and end-of-speech events from speech activity boundaries. - [#1946](https://github.com/livekit/agents-js/pull/1946) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`5e8431a`](https://github.com/livekit/agents-js/commit/5e8431a7044d764bfcb575905068a7e13d39b5cf), [`8ded843`](https://github.com/livekit/agents-js/commit/8ded84301a2eb9de306b3a0aab2548726a488c17), [`213b284`](https://github.com/livekit/agents-js/commit/213b2840bb7b71146801258a8537f3ba28f633ff), [`c20907c`](https://github.com/livekit/agents-js/commit/c20907c048dfc07746b78a1d1d98fdc751c4a814), [`a0144bb`](https://github.com/livekit/agents-js/commit/a0144bb862f16f0c468ae529698bd8ac98adb00f), [`a0144bb`](https://github.com/livekit/agents-js/commit/a0144bb862f16f0c468ae529698bd8ac98adb00f), [`36e6460`](https://github.com/livekit/agents-js/commit/36e64603f62e41106b7712ce3c5a373bb516ffcd), [`92d7244`](https://github.com/livekit/agents-js/commit/92d7244b4fa1282b649f222c2459c6cfdf059067), [`9738429`](https://github.com/livekit/agents-js/commit/973842982c4377958dad3e462ae05683181dcdb4), [`1f881c2`](https://github.com/livekit/agents-js/commit/1f881c2b485b0dc0fcb20b835a470c7b243a4899), [`a0144bb`](https://github.com/livekit/agents-js/commit/a0144bb862f16f0c468ae529698bd8ac98adb00f), [`6dbf08f`](https://github.com/livekit/agents-js/commit/6dbf08fdb780ee2b841b117ba96103732fa4814f), [`7a5da25`](https://github.com/livekit/agents-js/commit/7a5da253691d00c1699cf39abe5a61aea22b8331), [`42a5355`](https://github.com/livekit/agents-js/commit/42a5355be4a53bdc4c9e251cef09fbb9002f1655)]:
  - @livekit/agents@1.5.1

## 1.5.0

### Minor Changes

- Add OpenAI Responses provider tools for web search, file search, and code interpreter. - [#1674](https://github.com/livekit/agents-js/pull/1674) ([@toubatbrian](https://github.com/toubatbrian))

### Patch Changes

- Add `Agent.updateInstructions()` to update an agent's instructions mid-session (parity with Python). The change propagates the new instructions through the active `AgentActivity`, records an `AgentConfigUpdate` in the chat and session history, and syncs the realtime/stateless contexts. For OpenAI realtime, per-response instructions now preserve the session-level instructions instead of replacing them. - [#1674](https://github.com/livekit/agents-js/pull/1674) ([@toubatbrian](https://github.com/toubatbrian))

- Default OpenAI reasoning effort to `none` for `gpt-5.4-mini`. `*-chat-latest` models no longer send a default `reasoning_effort` (Python parity, and the API only accepts `medium` for them). - [#1674](https://github.com/livekit/agents-js/pull/1674) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`49f7567`](https://github.com/livekit/agents-js/commit/49f7567600e88f4b5479afab3d629983dca74f69), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`bfad336`](https://github.com/livekit/agents-js/commit/bfad336904ccb5b22acb489cd01d4bae2f393fb9), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a), [`51281bf`](https://github.com/livekit/agents-js/commit/51281bf04b72dc77718c2a3971644d0e2e3d8d9a)]:
  - @livekit/agents@1.5.0

## 1.4.11

### Patch Changes

- Updated dependencies []:
  - @livekit/agents@1.4.11

## 1.4.10

### Patch Changes

- Discard late OpenAI realtime responses after generateReply aborts or times out. - [#1897](https://github.com/livekit/agents-js/pull/1897) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`fafdeb68c59404adc3dfabaece10ea155a5b30c4`](https://github.com/livekit/agents-js/commit/fafdeb68c59404adc3dfabaece10ea155a5b30c4), [`8267bf37807276b012f5701fe072642ed4b03d87`](https://github.com/livekit/agents-js/commit/8267bf37807276b012f5701fe072642ed4b03d87), [`3ca09e5a3fc5ab615ab10f32b8ecb91f5855e3a3`](https://github.com/livekit/agents-js/commit/3ca09e5a3fc5ab615ab10f32b8ecb91f5855e3a3), [`7309e113bd98ba620e84cc216d12395e32662186`](https://github.com/livekit/agents-js/commit/7309e113bd98ba620e84cc216d12395e32662186), [`ad8e138fabad04b7b26069a5ae6d50ce56008037`](https://github.com/livekit/agents-js/commit/ad8e138fabad04b7b26069a5ae6d50ce56008037), [`ad8e138fabad04b7b26069a5ae6d50ce56008037`](https://github.com/livekit/agents-js/commit/ad8e138fabad04b7b26069a5ae6d50ce56008037), [`ad8e138fabad04b7b26069a5ae6d50ce56008037`](https://github.com/livekit/agents-js/commit/ad8e138fabad04b7b26069a5ae6d50ce56008037), [`ad8e138fabad04b7b26069a5ae6d50ce56008037`](https://github.com/livekit/agents-js/commit/ad8e138fabad04b7b26069a5ae6d50ce56008037), [`ad8e138fabad04b7b26069a5ae6d50ce56008037`](https://github.com/livekit/agents-js/commit/ad8e138fabad04b7b26069a5ae6d50ce56008037), [`06f29bf78f094e02d3ec8a8a6bb5d793c82d2a1f`](https://github.com/livekit/agents-js/commit/06f29bf78f094e02d3ec8a8a6bb5d793c82d2a1f)]:
  - @livekit/agents@1.4.10

## 1.4.9

### Patch Changes

- Updated dependencies [[`3c45ddaa6d7d6f3dbd52a4ed19462b59dced66a3`](https://github.com/livekit/agents-js/commit/3c45ddaa6d7d6f3dbd52a4ed19462b59dced66a3), [`bad0a7ffdade30a5c379d045201433e2afb32c8c`](https://github.com/livekit/agents-js/commit/bad0a7ffdade30a5c379d045201433e2afb32c8c), [`294782fbe47d185ac8adc1f58031a39084891a98`](https://github.com/livekit/agents-js/commit/294782fbe47d185ac8adc1f58031a39084891a98)]:
  - @livekit/agents@1.4.9

## 1.4.8

### Patch Changes

- Updated dependencies [[`d662ec6b2ff047a60e4f9215c99794748497b675`](https://github.com/livekit/agents-js/commit/d662ec6b2ff047a60e4f9215c99794748497b675)]:
  - @livekit/agents@1.4.8

## 1.4.7

### Patch Changes

- Fix DataStream avatars (Anam, Bey, D-ID, LemonSlice, Runway, Tavus, Trugen) stalling the - [#1795](https://github.com/livekit/agents-js/pull/1795) ([@smorimoto](https://github.com/smorimoto))
  conversation on user interruption when paired with the OpenAI Realtime API.

  `DataStreamAudioOutput` parsed the `lk.playback_finished` RPC payload with a compile-time-only
  `as PlaybackFinishedEvent` cast. The LiveKit avatar protocol serializes that payload with
  snake_case keys (`playback_position`, `synchronized_transcript`) — confirmed against Anam's
  live engine, which emits `{"playback_position": 2.0, "interrupted": true, "synchronized_transcript": null}`
  — so the camelCase `playbackPosition` read back `undefined`. That became
  `Math.floor(undefined * 1000) === NaN`, which `JSON.stringify` serializes as `null` in
  `conversation.item.truncate`; the OpenAI Realtime API then rejected the truncate with an
  `invalid_type` error and the interrupted turn could not recover.

  `DataStreamAudioOutput` now normalizes the wire payload (snake_case primary, camelCase
  fallback), which also restores the previously-dropped `synchronizedTranscript` on interrupted
  turns. As defense-in-depth, the realtime truncate path now clamps a non-finite `audioEndMs` to
  a valid non-negative integer in both `AgentActivity` and the OpenAI plugin so a malformed or
  absent playback position can never again serialize as `null`.

- Fix `openai` realtime STT (transcription session) failing on every model - [#1767](https://github.com/livekit/agents-js/pull/1767) ([@tsushanth](https://github.com/tsushanth))
  with `invalid_request_error.invalid_model` when connecting directly to
  `wss://api.openai.com/.../realtime`.

  OpenAI's native endpoint now treats a `?model=` query param on the
  WebSocket upgrade URL as selecting a conversation session, so the
  subsequent transcription-mode `session.update` is rejected — surfacing
  as `invalid_model` and a `4000` close. Drop the `?model=` parameter
  when the host is `api.openai.com` (the model is conveyed via
  `session.update → audio.input.transcription.model` instead).

  OpenAI-compatible proxies (LiteLLM, Cloudflare AI Gateway, etc.) still
  receive the model on the upgrade URL so they can route by model before
  the first frame, preserving the original intent of #1467.

- Updated dependencies [[`27a6e829350c13fcdca533d68f864bebda70de89`](https://github.com/livekit/agents-js/commit/27a6e829350c13fcdca533d68f864bebda70de89), [`9cc7215bc08c34f24b5d9f7f8fbe754d7e67c267`](https://github.com/livekit/agents-js/commit/9cc7215bc08c34f24b5d9f7f8fbe754d7e67c267), [`ed2364ad105d7fde9baccc463a7bdbffa6a1699c`](https://github.com/livekit/agents-js/commit/ed2364ad105d7fde9baccc463a7bdbffa6a1699c), [`ed2364ad105d7fde9baccc463a7bdbffa6a1699c`](https://github.com/livekit/agents-js/commit/ed2364ad105d7fde9baccc463a7bdbffa6a1699c), [`27a6e829350c13fcdca533d68f864bebda70de89`](https://github.com/livekit/agents-js/commit/27a6e829350c13fcdca533d68f864bebda70de89), [`e64698c2e67048ff577d5024488929193d0b60e4`](https://github.com/livekit/agents-js/commit/e64698c2e67048ff577d5024488929193d0b60e4), [`ec4a2a48d7ba1f6c20a86303b264188fa47fae0d`](https://github.com/livekit/agents-js/commit/ec4a2a48d7ba1f6c20a86303b264188fa47fae0d), [`e1acca813568869fd345b5eee16be211e8595d9b`](https://github.com/livekit/agents-js/commit/e1acca813568869fd345b5eee16be211e8595d9b), [`bb8e6251354062714e39ae5a44244e1ef65b385b`](https://github.com/livekit/agents-js/commit/bb8e6251354062714e39ae5a44244e1ef65b385b), [`ed2364ad105d7fde9baccc463a7bdbffa6a1699c`](https://github.com/livekit/agents-js/commit/ed2364ad105d7fde9baccc463a7bdbffa6a1699c)]:
  - @livekit/agents@1.4.7

## 1.4.6

### Patch Changes

- Fix trailing whitespace formatting in realtime model options - [#1705](https://github.com/livekit/agents-js/pull/1705) ([@tinalenguyen](https://github.com/tinalenguyen))

- Add Reasoning param for gpt-realtime-2\* model family - [#1575](https://github.com/livekit/agents-js/pull/1575) ([@yaniv-peretz](https://github.com/yaniv-peretz))

- Preserve OpenAI Responses assistant message phase metadata across follow-up requests. - [#1720](https://github.com/livekit/agents-js/pull/1720) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Skip empty OpenAI realtime chat messages when updating remote chat context. - [#1721](https://github.com/livekit/agents-js/pull/1721) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Handle string OpenAI realtime response status details. - [#1728](https://github.com/livekit/agents-js/pull/1728) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`2eeccad1136111152a461765a71271c03c339a3b`](https://github.com/livekit/agents-js/commit/2eeccad1136111152a461765a71271c03c339a3b), [`27de4099f0bd66aa02a5aa040f00767b855742e2`](https://github.com/livekit/agents-js/commit/27de4099f0bd66aa02a5aa040f00767b855742e2), [`84cec47eb2af21bfead10878b866e1b564226ac1`](https://github.com/livekit/agents-js/commit/84cec47eb2af21bfead10878b866e1b564226ac1), [`1a3ef4c9332f435f88fc716c791d6263164ecb2e`](https://github.com/livekit/agents-js/commit/1a3ef4c9332f435f88fc716c791d6263164ecb2e), [`ef27e91427a06d336e6343bdec55966b45ec5b69`](https://github.com/livekit/agents-js/commit/ef27e91427a06d336e6343bdec55966b45ec5b69), [`5267ce6a582191a607bd76f3db90123586636713`](https://github.com/livekit/agents-js/commit/5267ce6a582191a607bd76f3db90123586636713), [`b942b0d02ea44a86b887bcae36a5b4b0d417312d`](https://github.com/livekit/agents-js/commit/b942b0d02ea44a86b887bcae36a5b4b0d417312d), [`596285f50e7537b5faf3739765b6b7df827b0823`](https://github.com/livekit/agents-js/commit/596285f50e7537b5faf3739765b6b7df827b0823), [`1d27d25a5c26a178929c520f1cc58861239469ad`](https://github.com/livekit/agents-js/commit/1d27d25a5c26a178929c520f1cc58861239469ad), [`36b4f7538b6cfa85e28834b17600d18f851a76cc`](https://github.com/livekit/agents-js/commit/36b4f7538b6cfa85e28834b17600d18f851a76cc), [`3f3969223569e63eb98d57abfcb2b0d6345f9981`](https://github.com/livekit/agents-js/commit/3f3969223569e63eb98d57abfcb2b0d6345f9981), [`5154150131b0c62290b0ad84170927417b558765`](https://github.com/livekit/agents-js/commit/5154150131b0c62290b0ad84170927417b558765), [`7ed8af73c1a893d051f533642235107f52183efc`](https://github.com/livekit/agents-js/commit/7ed8af73c1a893d051f533642235107f52183efc), [`b55a41181bd377f90cd48388dacf653f2eb1a15f`](https://github.com/livekit/agents-js/commit/b55a41181bd377f90cd48388dacf653f2eb1a15f), [`ac49bfe7639a7772bf128e337d0dd2e371eb66d5`](https://github.com/livekit/agents-js/commit/ac49bfe7639a7772bf128e337d0dd2e371eb66d5), [`97e17e3c69834cef22c74bc3cc13c5a38b9115a8`](https://github.com/livekit/agents-js/commit/97e17e3c69834cef22c74bc3cc13c5a38b9115a8), [`c220cfd5a32a2eb5c0e9c0e896ea3510580a08ff`](https://github.com/livekit/agents-js/commit/c220cfd5a32a2eb5c0e9c0e896ea3510580a08ff), [`7d3b9b531c08286d4389bea9e231824bd6110f1b`](https://github.com/livekit/agents-js/commit/7d3b9b531c08286d4389bea9e231824bd6110f1b)]:
  - @livekit/agents@1.4.6

## 1.4.5

### Patch Changes

- fix(plugin-openai): honor OPENAI_BASE_URL for Realtime defaults. - [#1650](https://github.com/livekit/agents-js/pull/1650) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- fix(plugin-openai): include OpenAI Realtime response status details in incomplete response logs. - [#1631](https://github.com/livekit/agents-js/pull/1631) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- fix(llm): sort function tools to keep tool order invariant. - [#1641](https://github.com/livekit/agents-js/pull/1641) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- feat(plugin-openai): stream `input_audio_transcription.delta` events on the OpenAI Realtime API as `UserInputTranscribed` partials (`isFinal: false`). Enables word-by-word user transcripts with `gpt-realtime-whisper` and any future delta-emitting transcription model. Accumulators are cleared on `.completed`, `.failed`, `conversation.item.deleted`, session close, and reconnect; `.failed` now emits a closing `isFinal: true` event when partials had streamed so consumers don't hang. - [#1581](https://github.com/livekit/agents-js/pull/1581) ([@jjsquillante](https://github.com/jjsquillante))

- Updated dependencies [[`278af00740f8ade253485afc1d51a19382cb5a2c`](https://github.com/livekit/agents-js/commit/278af00740f8ade253485afc1d51a19382cb5a2c), [`7c1cfcb1237f4aa7d36669754fc388bbaa872a71`](https://github.com/livekit/agents-js/commit/7c1cfcb1237f4aa7d36669754fc388bbaa872a71), [`703cffbfda8a8b830b78f2c89e0b2284244dc120`](https://github.com/livekit/agents-js/commit/703cffbfda8a8b830b78f2c89e0b2284244dc120), [`22b24ae18ca4f3dd690a948e9f9ab3ac9cdad4b0`](https://github.com/livekit/agents-js/commit/22b24ae18ca4f3dd690a948e9f9ab3ac9cdad4b0), [`8524731b39097fe521952f83b210b999834bbeda`](https://github.com/livekit/agents-js/commit/8524731b39097fe521952f83b210b999834bbeda), [`aa8d427391a79ec8e2ccda103e1460c720b73acf`](https://github.com/livekit/agents-js/commit/aa8d427391a79ec8e2ccda103e1460c720b73acf), [`4207d54c037ad0206814ae5e246735e357bb4c3b`](https://github.com/livekit/agents-js/commit/4207d54c037ad0206814ae5e246735e357bb4c3b), [`106c2b6820751ce3802d77e1e1e74ece130efc89`](https://github.com/livekit/agents-js/commit/106c2b6820751ce3802d77e1e1e74ece130efc89), [`710d112f70ce1134f3098729cda6a950d1deb66c`](https://github.com/livekit/agents-js/commit/710d112f70ce1134f3098729cda6a950d1deb66c), [`7479bd4640d2d82a4f0263dc0745e72bab733127`](https://github.com/livekit/agents-js/commit/7479bd4640d2d82a4f0263dc0745e72bab733127), [`b157d241ffaf402c0a2b8dc05dbf7e9ed96d21ee`](https://github.com/livekit/agents-js/commit/b157d241ffaf402c0a2b8dc05dbf7e9ed96d21ee), [`181c868d75fe8828e5193fc530f454d52fc776e0`](https://github.com/livekit/agents-js/commit/181c868d75fe8828e5193fc530f454d52fc776e0), [`f470e5531da74d66484194125fc0f950b5a53431`](https://github.com/livekit/agents-js/commit/f470e5531da74d66484194125fc0f950b5a53431), [`453b69965e0075f634f79c323194ceb16ccfe1a6`](https://github.com/livekit/agents-js/commit/453b69965e0075f634f79c323194ceb16ccfe1a6), [`0a27a700dcef89e6202872024d73452b47025788`](https://github.com/livekit/agents-js/commit/0a27a700dcef89e6202872024d73452b47025788), [`0f29f6bd34559ba98544c2c9621936b44a0573b8`](https://github.com/livekit/agents-js/commit/0f29f6bd34559ba98544c2c9621936b44a0573b8), [`c5eaadd27748aa2a69a4cb1a72b3de652fa841ef`](https://github.com/livekit/agents-js/commit/c5eaadd27748aa2a69a4cb1a72b3de652fa841ef), [`154189e4af2149c580aeaba7dfe3a8c79f3d682d`](https://github.com/livekit/agents-js/commit/154189e4af2149c580aeaba7dfe3a8c79f3d682d), [`d85a30757405158fb3182be1c77aaec6acecdd67`](https://github.com/livekit/agents-js/commit/d85a30757405158fb3182be1c77aaec6acecdd67), [`ee078ec394e697a989bd0faf53aa043392fa7ae4`](https://github.com/livekit/agents-js/commit/ee078ec394e697a989bd0faf53aa043392fa7ae4), [`7af2f8ebafe86fae52854ddc73b253f2d29da286`](https://github.com/livekit/agents-js/commit/7af2f8ebafe86fae52854ddc73b253f2d29da286), [`33578844ba169f1485465ea96346567c449b7ea7`](https://github.com/livekit/agents-js/commit/33578844ba169f1485465ea96346567c449b7ea7), [`62c8278eb1294088cad66285a799e84e20799eaf`](https://github.com/livekit/agents-js/commit/62c8278eb1294088cad66285a799e84e20799eaf), [`35a33ff0f89a23b17ea3ad79c642188e66e31604`](https://github.com/livekit/agents-js/commit/35a33ff0f89a23b17ea3ad79c642188e66e31604), [`ee078ec394e697a989bd0faf53aa043392fa7ae4`](https://github.com/livekit/agents-js/commit/ee078ec394e697a989bd0faf53aa043392fa7ae4), [`dfb34c27b8cb075ed77e63ceb5286fc504122abd`](https://github.com/livekit/agents-js/commit/dfb34c27b8cb075ed77e63ceb5286fc504122abd), [`98a46dd366fa69f9270d3ae780e50740ffe72c8a`](https://github.com/livekit/agents-js/commit/98a46dd366fa69f9270d3ae780e50740ffe72c8a), [`278af00740f8ade253485afc1d51a19382cb5a2c`](https://github.com/livekit/agents-js/commit/278af00740f8ade253485afc1d51a19382cb5a2c)]:
  - @livekit/agents@1.4.5

## 1.4.4

### Patch Changes

- fix(openai): respect `baseURL` scheme when building WebSocket URLs - [#1540](https://github.com/livekit/agents-js/pull/1540) ([@enriqueespaillat-gyde](https://github.com/enriqueespaillat-gyde))

  The Responses-API LLM (`ws/llm.ts`), realtime STT (`stt.ts`), and
  conversational Realtime endpoint (`realtime/realtime_model.ts`) all
  build their upgrade URL from `baseURL` but either force-mapped
  `http://` to `wss://` (LLM) or left `http://` unchanged (STT, Realtime),
  producing an invalid WebSocket URL or a spurious TLS handshake against
  a plain-HTTP listener. The scheme of `baseURL` is now respected:
  `http://` maps to `ws://` and `https://` maps to `wss://`. OpenAI's
  native endpoint is HTTPS, so this is a no-op for direct connections.

- fix(voice): cancel realtime generation when speech is interrupted - [#1503](https://github.com/livekit/agents-js/pull/1503) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`cb180deca230980b4e110ce41f7af8bfc15b4a26`](https://github.com/livekit/agents-js/commit/cb180deca230980b4e110ce41f7af8bfc15b4a26), [`8db7f95640ee7c81f30ed75b3b0ef48fc476a0eb`](https://github.com/livekit/agents-js/commit/8db7f95640ee7c81f30ed75b3b0ef48fc476a0eb), [`208c211a7ceeac9d6fa21c2c04326520e56a0609`](https://github.com/livekit/agents-js/commit/208c211a7ceeac9d6fa21c2c04326520e56a0609), [`ec592ce9276759e8df778ca37869b484044d929f`](https://github.com/livekit/agents-js/commit/ec592ce9276759e8df778ca37869b484044d929f), [`d05fe6331985bc994a74d79eeceaf46cb1e2fbe2`](https://github.com/livekit/agents-js/commit/d05fe6331985bc994a74d79eeceaf46cb1e2fbe2), [`33bda3eb9f6a33d637850657d2cf827bac309114`](https://github.com/livekit/agents-js/commit/33bda3eb9f6a33d637850657d2cf827bac309114), [`3546a497ab63de7d49afb100f33b4c4b426f62b6`](https://github.com/livekit/agents-js/commit/3546a497ab63de7d49afb100f33b4c4b426f62b6), [`3d589f909661ebdc2527b1f4713159bdf320f7ba`](https://github.com/livekit/agents-js/commit/3d589f909661ebdc2527b1f4713159bdf320f7ba), [`35856dc3ae00de7b8308ff6f0ab45d959274180c`](https://github.com/livekit/agents-js/commit/35856dc3ae00de7b8308ff6f0ab45d959274180c)]:
  - @livekit/agents@1.4.4

## 1.4.3

### Patch Changes

- fix(openai): include `?model=` on Responses-API and realtime STT WebSocket URLs - [#1467](https://github.com/livekit/agents-js/pull/1467) ([@enriqueespaillat-gyde](https://github.com/enriqueespaillat-gyde))

  OpenAI-compatible gateways (LiteLLM, Cloudflare AI Gateway, Helicone,
  Portkey, etc.) can only see the URL at the WebSocket upgrade — they
  cannot read the subsequent `session.update` / `response.create` frame to
  determine which backend to dial. The `realtime/realtime_model.ts`
  conversational endpoint already includes the model in the upgrade URL;
  this aligns the Responses-API LLM and realtime STT paths with the same
  convention. OpenAI's native endpoints accept and ignore the parameter,
  so this is a no-op for direct connections.

- Updated dependencies [[`cdcb4ba17a61981292c9b8e816bc624e7064f6af`](https://github.com/livekit/agents-js/commit/cdcb4ba17a61981292c9b8e816bc624e7064f6af), [`10236d90533600f5eee65c40792499d937cb48ba`](https://github.com/livekit/agents-js/commit/10236d90533600f5eee65c40792499d937cb48ba), [`26716df780ee8334dd4975add698e4c562bdc9d6`](https://github.com/livekit/agents-js/commit/26716df780ee8334dd4975add698e4c562bdc9d6), [`a379a2ad67b9af06c2943d191173184c009f6ad1`](https://github.com/livekit/agents-js/commit/a379a2ad67b9af06c2943d191173184c009f6ad1), [`63d1c7e88bc542223e4386585ac14efa94903992`](https://github.com/livekit/agents-js/commit/63d1c7e88bc542223e4386585ac14efa94903992), [`60ddb656072ab34ec5dad8274e8f9bf96ff37c8e`](https://github.com/livekit/agents-js/commit/60ddb656072ab34ec5dad8274e8f9bf96ff37c8e), [`b7fdbe1f93b9551406c754cfb1f3273cf97efbcc`](https://github.com/livekit/agents-js/commit/b7fdbe1f93b9551406c754cfb1f3273cf97efbcc), [`213385270e23d70b97d330be87fa30c3eb5d92d1`](https://github.com/livekit/agents-js/commit/213385270e23d70b97d330be87fa30c3eb5d92d1), [`a8361c16c595226815e64293796544a23a35d14d`](https://github.com/livekit/agents-js/commit/a8361c16c595226815e64293796544a23a35d14d), [`01da76ac68fe82f81442247d7c6a088edda78505`](https://github.com/livekit/agents-js/commit/01da76ac68fe82f81442247d7c6a088edda78505), [`abb23c88e9e597d4047324c0af9295ada2fb03c9`](https://github.com/livekit/agents-js/commit/abb23c88e9e597d4047324c0af9295ada2fb03c9), [`a48c822fbdbc39b403966f80f23207e57a542e91`](https://github.com/livekit/agents-js/commit/a48c822fbdbc39b403966f80f23207e57a542e91), [`6402cbc91741fb0c4808d81e82f51f8f6b46780e`](https://github.com/livekit/agents-js/commit/6402cbc91741fb0c4808d81e82f51f8f6b46780e)]:
  - @livekit/agents@1.4.3

## 1.4.2

### Patch Changes

- Fail download-files when plugin downloads fail - [#1481](https://github.com/livekit/agents-js/pull/1481) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`1ad05ff49c223ef90ac7b5c325d184e9ff1138d2`](https://github.com/livekit/agents-js/commit/1ad05ff49c223ef90ac7b5c325d184e9ff1138d2), [`c049c9349682dec5c09f054ee6fe7c6a4644c201`](https://github.com/livekit/agents-js/commit/c049c9349682dec5c09f054ee6fe7c6a4644c201), [`67018d5730e2a63b304f39a04a3fc1fa79b02dce`](https://github.com/livekit/agents-js/commit/67018d5730e2a63b304f39a04a3fc1fa79b02dce), [`d40997c7af65fd9f9b92b8b6de671c568a60bded`](https://github.com/livekit/agents-js/commit/d40997c7af65fd9f9b92b8b6de671c568a60bded), [`2a31b8d7db220dc156ed200148032b771cf18b85`](https://github.com/livekit/agents-js/commit/2a31b8d7db220dc156ed200148032b771cf18b85), [`15fccea771304a7cc7326ba4e4b30524e0dbf843`](https://github.com/livekit/agents-js/commit/15fccea771304a7cc7326ba4e4b30524e0dbf843)]:
  - @livekit/agents@1.4.2

## 1.4.1

### Patch Changes

- fix(openai,baseten): wire TTS `close()` to cancel in-flight synthesis requests - [#1439](https://github.com/livekit/agents-js/pull/1439) ([@u9g](https://github.com/u9g))

- fix(openai): `LLM.withOllama` was using the OctoAI base URL and model; default to `http://localhost:11434/v1` and `llama3.1` - [#1468](https://github.com/livekit/agents-js/pull/1468) ([@u9g](https://github.com/u9g))

- Support OpenAI Realtime Whisper STT - [#1429](https://github.com/livekit/agents-js/pull/1429) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`0c038ff92902f42023a73cbae67046fa9406bcd9`](https://github.com/livekit/agents-js/commit/0c038ff92902f42023a73cbae67046fa9406bcd9), [`8e986d3508995598f9b06069bc2c1eb8abd14782`](https://github.com/livekit/agents-js/commit/8e986d3508995598f9b06069bc2c1eb8abd14782), [`90ae41698b20a900e698db7dc683b98c5be0366d`](https://github.com/livekit/agents-js/commit/90ae41698b20a900e698db7dc683b98c5be0366d), [`e449263c2678c9e956c4654d83cedd3da907e9cd`](https://github.com/livekit/agents-js/commit/e449263c2678c9e956c4654d83cedd3da907e9cd), [`f4b0a9e46f44fcf35fd8db2c325653fd38753be4`](https://github.com/livekit/agents-js/commit/f4b0a9e46f44fcf35fd8db2c325653fd38753be4), [`872ebcc838c74486af17c2c9fb782e2a87a4f419`](https://github.com/livekit/agents-js/commit/872ebcc838c74486af17c2c9fb782e2a87a4f419), [`405e376571968398e24ef9fbf318275e6f2911d7`](https://github.com/livekit/agents-js/commit/405e376571968398e24ef9fbf318275e6f2911d7), [`c66c97a719e5a37574325e06ffbba80f531d57af`](https://github.com/livekit/agents-js/commit/c66c97a719e5a37574325e06ffbba80f531d57af), [`4dc2802834fcc691ed3c30075f9ce0bb0682c65f`](https://github.com/livekit/agents-js/commit/4dc2802834fcc691ed3c30075f9ce0bb0682c65f), [`a3b34f2834a56c386928869a322215460858f351`](https://github.com/livekit/agents-js/commit/a3b34f2834a56c386928869a322215460858f351), [`d9c3d8b3c070955784a55b853dd24fc62e35e4ea`](https://github.com/livekit/agents-js/commit/d9c3d8b3c070955784a55b853dd24fc62e35e4ea)]:
  - @livekit/agents@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [[`5dcb659abb7155dd09edd483ef9f331d3ea4c71f`](https://github.com/livekit/agents-js/commit/5dcb659abb7155dd09edd483ef9f331d3ea4c71f), [`6df9c2830ae97d00a97e74b1ebdee861266ac5ac`](https://github.com/livekit/agents-js/commit/6df9c2830ae97d00a97e74b1ebdee861266ac5ac), [`6df9c2830ae97d00a97e74b1ebdee861266ac5ac`](https://github.com/livekit/agents-js/commit/6df9c2830ae97d00a97e74b1ebdee861266ac5ac), [`7cd03882c19f1623cede60813e7cd25388bb6d53`](https://github.com/livekit/agents-js/commit/7cd03882c19f1623cede60813e7cd25388bb6d53), [`2f4714beec26a6b2b6f57ec64903b885c162d630`](https://github.com/livekit/agents-js/commit/2f4714beec26a6b2b6f57ec64903b885c162d630), [`0f4cd614d84e600e6657585c1d00f27d9c1473c1`](https://github.com/livekit/agents-js/commit/0f4cd614d84e600e6657585c1d00f27d9c1473c1), [`657f9ad4090280d1c53cace2e8b7bdf15291cbb2`](https://github.com/livekit/agents-js/commit/657f9ad4090280d1c53cace2e8b7bdf15291cbb2)]:
  - @livekit/agents@1.4.0

## 1.3.4

### Patch Changes

- Updated dependencies [[`5204a062ff87512add929aab3b31285557c36667`](https://github.com/livekit/agents-js/commit/5204a062ff87512add929aab3b31285557c36667)]:
  - @livekit/agents@1.3.4

## 1.3.3

### Patch Changes

- fix(openai realtime): reject pending response future on error event. When the OpenAI Realtime API returns an `error` event referencing the `event_id` of a `response.create` we issued, the corresponding future created by `generateReply()` is now rejected instead of left hanging. Ports livekit/agents#5576. - [#1384](https://github.com/livekit/agents-js/pull/1384) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`943d4eb6c3faebea915ffe3344b674c704376602`](https://github.com/livekit/agents-js/commit/943d4eb6c3faebea915ffe3344b674c704376602), [`87e7f34ac35a0a5dfc3f904b3632468249876844`](https://github.com/livekit/agents-js/commit/87e7f34ac35a0a5dfc3f904b3632468249876844), [`5898229d387c72691d791d34901aad2a12877d94`](https://github.com/livekit/agents-js/commit/5898229d387c72691d791d34901aad2a12877d94)]:
  - @livekit/agents@1.3.3

## 1.3.2

### Patch Changes

- fix(openai): forward session.update on RealtimeSession.updateOptions - [#1303](https://github.com/livekit/agents-js/pull/1303) ([@toubatbrian](https://github.com/toubatbrian))

  `RealtimeSession.updateOptions()` compared against the shared `RealtimeModel._options`, but the same call mutated that shared object before forwarding to sessions. The diff always saw "no change" and no `session.update` was sent to OpenAI.

  Give each `RealtimeSession` its own `_options` copy so the per-session diff is independent of the model-level state and of any other sessions sharing the same model.

  Ports [livekit/agents#5531](https://github.com/livekit/agents/pull/5531).

- Updated dependencies [[`08b643035d4d829c04e928e93d30d27047dace5e`](https://github.com/livekit/agents-js/commit/08b643035d4d829c04e928e93d30d27047dace5e), [`cd6dbe58537d9e44a0545cafaf57ea3e896035bf`](https://github.com/livekit/agents-js/commit/cd6dbe58537d9e44a0545cafaf57ea3e896035bf), [`a9d4422cf8742688b862bad9546e4a0cc4ae1e49`](https://github.com/livekit/agents-js/commit/a9d4422cf8742688b862bad9546e4a0cc4ae1e49), [`70835c8fc3a3be29f3f38e79633b46d790be8b70`](https://github.com/livekit/agents-js/commit/70835c8fc3a3be29f3f38e79633b46d790be8b70), [`f93cace31358849b460abbc22b02b8d45e07be70`](https://github.com/livekit/agents-js/commit/f93cace31358849b460abbc22b02b8d45e07be70), [`023eb42b863674a8d26e6a32e029807b33652eb7`](https://github.com/livekit/agents-js/commit/023eb42b863674a8d26e6a32e029807b33652eb7), [`c92c0efd1201233a457c0e3d71b2174a1e54a99e`](https://github.com/livekit/agents-js/commit/c92c0efd1201233a457c0e3d71b2174a1e54a99e), [`27fa75d68e0b92e0f37c1112c8885cb9a07d7301`](https://github.com/livekit/agents-js/commit/27fa75d68e0b92e0f37c1112c8885cb9a07d7301), [`fb8c49e5c00ab0a6d1307b1c2264194c4e8de964`](https://github.com/livekit/agents-js/commit/fb8c49e5c00ab0a6d1307b1c2264194c4e8de964), [`befef96115e5a67564af6c0e3a582f46a4b5a1fd`](https://github.com/livekit/agents-js/commit/befef96115e5a67564af6c0e3a582f46a4b5a1fd), [`881f4216ae17a83e3bf7c9ce5e56c4cd6d6105f9`](https://github.com/livekit/agents-js/commit/881f4216ae17a83e3bf7c9ce5e56c4cd6d6105f9), [`9e9148c8d259f0e6c543508f1edd25649895c014`](https://github.com/livekit/agents-js/commit/9e9148c8d259f0e6c543508f1edd25649895c014), [`ffff8ca4779112c3ba528d3d8e2087f06147b994`](https://github.com/livekit/agents-js/commit/ffff8ca4779112c3ba528d3d8e2087f06147b994)]:
  - @livekit/agents@1.3.2

## 1.3.1

### Patch Changes

- Revert "chore(openai): remove STT.withGroq constructor" (#1321) - [#1330](https://github.com/livekit/agents-js/pull/1330) ([@toubatbrian](https://github.com/toubatbrian))

- chore(openai): update production models on groq - [#1317](https://github.com/livekit/agents-js/pull/1317) ([@davidzhao](https://github.com/davidzhao))

- Updated dependencies [[`98635185eb5a9c11f49d4216622cf0ae6195dcd1`](https://github.com/livekit/agents-js/commit/98635185eb5a9c11f49d4216622cf0ae6195dcd1), [`12874304cbfc8d16a1ee225b1b408175457dc747`](https://github.com/livekit/agents-js/commit/12874304cbfc8d16a1ee225b1b408175457dc747), [`54f108e0d9a521ee4c2486f3cc68f6ff4a4793ff`](https://github.com/livekit/agents-js/commit/54f108e0d9a521ee4c2486f3cc68f6ff4a4793ff), [`cd60f8f5217acbf1ed7192d2983685f870b24b4b`](https://github.com/livekit/agents-js/commit/cd60f8f5217acbf1ed7192d2983685f870b24b4b), [`4abc309236dff93202dd24dd3772821faaa295df`](https://github.com/livekit/agents-js/commit/4abc309236dff93202dd24dd3772821faaa295df)]:
  - @livekit/agents@1.3.1

## 1.3.0

### Patch Changes

- Updated dependencies [[`d810b3fb05bed486e42e37e6a16845c11c56bb5a`](https://github.com/livekit/agents-js/commit/d810b3fb05bed486e42e37e6a16845c11c56bb5a), [`fd622d5319cb9ce412f85c8cdb1b3a322f38556b`](https://github.com/livekit/agents-js/commit/fd622d5319cb9ce412f85c8cdb1b3a322f38556b), [`90f5601de4a3b8e8eecd2b05c73e815a21fe7556`](https://github.com/livekit/agents-js/commit/90f5601de4a3b8e8eecd2b05c73e815a21fe7556)]:
  - @livekit/agents@1.3.0

## 1.2.8

### Patch Changes

- Updated dependencies [[`ebb5d63a7fc05d5297c895ff99b7e76a81926321`](https://github.com/livekit/agents-js/commit/ebb5d63a7fc05d5297c895ff99b7e76a81926321), [`71bb39efa8aa0d82126e76db35c121235f040f2f`](https://github.com/livekit/agents-js/commit/71bb39efa8aa0d82126e76db35c121235f040f2f), [`3e67a904cf68275f26f9f30beb9c40d519e67b15`](https://github.com/livekit/agents-js/commit/3e67a904cf68275f26f9f30beb9c40d519e67b15), [`216f7630179d3d3bddb87ad71f1eb55dd20003ca`](https://github.com/livekit/agents-js/commit/216f7630179d3d3bddb87ad71f1eb55dd20003ca)]:
  - @livekit/agents@1.2.8

## 1.2.7

### Patch Changes

- remove realtimemodelbeta, support both preview and GA azure openai realtime modes - [#1243](https://github.com/livekit/agents-js/pull/1243) ([@tinalenguyen](https://github.com/tinalenguyen))

- Update all ws usage to use the same version - [#1239](https://github.com/livekit/agents-js/pull/1239) ([@lukasIO](https://github.com/lukasIO))

- feat(openai): expose `maxOutputTokens` on Responses API LLM - [#1252](https://github.com/livekit/agents-js/pull/1252) ([@piyush-gambhir](https://github.com/piyush-gambhir))

- xAI STT plugin - [#1260](https://github.com/livekit/agents-js/pull/1260) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`b5826a8ccf24b0d79b6e9c9aede32a6cf215b010`](https://github.com/livekit/agents-js/commit/b5826a8ccf24b0d79b6e9c9aede32a6cf215b010), [`ba1ea76110ba625f1c302ec73f0e8bef5546ad76`](https://github.com/livekit/agents-js/commit/ba1ea76110ba625f1c302ec73f0e8bef5546ad76), [`49f6e27a12bd977cf9dc901d8b2a432a6a67664c`](https://github.com/livekit/agents-js/commit/49f6e27a12bd977cf9dc901d8b2a432a6a67664c), [`27c091d738f89510e4ba29452cc966ef63ed7f6f`](https://github.com/livekit/agents-js/commit/27c091d738f89510e4ba29452cc966ef63ed7f6f), [`54b641c7c9774e4a7533a4c037380edf73bb1940`](https://github.com/livekit/agents-js/commit/54b641c7c9774e4a7533a4c037380edf73bb1940), [`b678ee9062d3cdfcac4590ca2f8efa0c9adfde5a`](https://github.com/livekit/agents-js/commit/b678ee9062d3cdfcac4590ca2f8efa0c9adfde5a), [`3481aa51174e49df88e783969b933e10ba1bfc7e`](https://github.com/livekit/agents-js/commit/3481aa51174e49df88e783969b933e10ba1bfc7e), [`df8d0ca3b2f065e398488ac9d007c2c45c5c8145`](https://github.com/livekit/agents-js/commit/df8d0ca3b2f065e398488ac9d007c2c45c5c8145), [`9b71796756765e66e4a76509547d24d37ae18ed9`](https://github.com/livekit/agents-js/commit/9b71796756765e66e4a76509547d24d37ae18ed9), [`42acf87100e66cced6b52a60fbd049a45932a36e`](https://github.com/livekit/agents-js/commit/42acf87100e66cced6b52a60fbd049a45932a36e), [`c639206d53e6d62667b36ff2a36da35c7d9c59b3`](https://github.com/livekit/agents-js/commit/c639206d53e6d62667b36ff2a36da35c7d9c59b3)]:
  - @livekit/agents@1.2.7

## 1.2.6

### Patch Changes

- Updated dependencies [[`02e6d685149191a743abcdaf9a7514da5250c9ab`](https://github.com/livekit/agents-js/commit/02e6d685149191a743abcdaf9a7514da5250c9ab), [`dfe5f1b9761d863c729fe45764348cfcc31d8adb`](https://github.com/livekit/agents-js/commit/dfe5f1b9761d863c729fe45764348cfcc31d8adb), [`1070190afb5037ec7dd88a43d2f273e5dd94b63c`](https://github.com/livekit/agents-js/commit/1070190afb5037ec7dd88a43d2f273e5dd94b63c)]:
  - @livekit/agents@1.2.6

## 1.2.5

### Patch Changes

- expose serviceTier in CompletionUsage from OpenAI Responses API - [#1205](https://github.com/livekit/agents-js/pull/1205) ([@piyush-gambhir](https://github.com/piyush-gambhir))

- - Make reusable Realtime Session across Handoffs & Agent Tasks - [#1177](https://github.com/livekit/agents-js/pull/1177) ([@toubatbrian](https://github.com/toubatbrian))
  - Add say() capability to phonic realtime model
- Updated dependencies [[`a4ed445ba9140bc1c091e7ecbd6ad394ba2d5e8d`](https://github.com/livekit/agents-js/commit/a4ed445ba9140bc1c091e7ecbd6ad394ba2d5e8d), [`8a06cacb6f183e44b333da95ee706370b99eb597`](https://github.com/livekit/agents-js/commit/8a06cacb6f183e44b333da95ee706370b99eb597), [`a6f5c939e72aae8f8596636d0e425255499cc13e`](https://github.com/livekit/agents-js/commit/a6f5c939e72aae8f8596636d0e425255499cc13e), [`f7d11deb098222c916ab03808e6c342b2c83dfc9`](https://github.com/livekit/agents-js/commit/f7d11deb098222c916ab03808e6c342b2c83dfc9), [`a6f5c939e72aae8f8596636d0e425255499cc13e`](https://github.com/livekit/agents-js/commit/a6f5c939e72aae8f8596636d0e425255499cc13e), [`a6f5c939e72aae8f8596636d0e425255499cc13e`](https://github.com/livekit/agents-js/commit/a6f5c939e72aae8f8596636d0e425255499cc13e)]:
  - @livekit/agents@1.2.5

## 1.2.4

### Patch Changes

- add serviceTier parameter to Responses API LLM for parity with Chat Completions LLM - [#1206](https://github.com/livekit/agents-js/pull/1206) ([@piyush-gambhir](https://github.com/piyush-gambhir))

- Updated dependencies [[`3e653445119694ce1c1f67673a459c084475b53a`](https://github.com/livekit/agents-js/commit/3e653445119694ce1c1f67673a459c084475b53a), [`e399b9b3f51074f749a1946eb0ea5ce7fb03c297`](https://github.com/livekit/agents-js/commit/e399b9b3f51074f749a1946eb0ea5ce7fb03c297), [`b407494ca2a417584a5f0fccebfb6bda6ce0eb0c`](https://github.com/livekit/agents-js/commit/b407494ca2a417584a5f0fccebfb6bda6ce0eb0c), [`a044ea3c8346324f1a938b32b7c412ccf4f9cc0e`](https://github.com/livekit/agents-js/commit/a044ea3c8346324f1a938b32b7c412ccf4f9cc0e), [`77a8355c222661e8b4256a3c6ee81f6eaed2fae7`](https://github.com/livekit/agents-js/commit/77a8355c222661e8b4256a3c6ee81f6eaed2fae7)]:
  - @livekit/agents@1.2.4

## 1.2.3

### Patch Changes

- fix: Address 6 bugs from Detail scan (March 25) - [#1182](https://github.com/livekit/agents-js/pull/1182) ([@toubatbrian](https://github.com/toubatbrian))

  - inference/llm: pass abort signal to OpenAI SDK and check abort in outer streaming loop
  - llm/fallback_adapter: call tryRecovery() before throwing on mid-stream failure
  - openai/realtime: clear responseCreatedFutures on reconnect to prevent generateReply() hang
  - deepgram/tts: reject on network errors instead of swallowing them
  - cpu: remove Math.max clamp in cgroup v1 so fractional CPU limits are reported correctly
  - openai/responses: handle response.failed event in HTTP streaming

- Updated dependencies [[`3fee5c2118e7a33b0f55843ee6f36a4f10936f8b`](https://github.com/livekit/agents-js/commit/3fee5c2118e7a33b0f55843ee6f36a4f10936f8b), [`3a0cf84ce9ca910b92c61eb04d180fd43471a0fc`](https://github.com/livekit/agents-js/commit/3a0cf84ce9ca910b92c61eb04d180fd43471a0fc), [`6ae32034457d819b5df59bc2b4e772200e0afad7`](https://github.com/livekit/agents-js/commit/6ae32034457d819b5df59bc2b4e772200e0afad7), [`50a650b6cb3af13007190f55a41bbe17ac2b4696`](https://github.com/livekit/agents-js/commit/50a650b6cb3af13007190f55a41bbe17ac2b4696), [`4a94843f12746cfab47d616c3f92428a2c95a7fc`](https://github.com/livekit/agents-js/commit/4a94843f12746cfab47d616c3f92428a2c95a7fc)]:
  - @livekit/agents@1.2.3

## 1.2.2

### Patch Changes

- Fix redundant realtime events - [#1162](https://github.com/livekit/agents-js/pull/1162) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`a4cffe18728b5d41a26653b2cbdce1f2fb45c8d9`](https://github.com/livekit/agents-js/commit/a4cffe18728b5d41a26653b2cbdce1f2fb45c8d9), [`e2bafbca7c2ccbd0f163303305e6eef0c318fa20`](https://github.com/livekit/agents-js/commit/e2bafbca7c2ccbd0f163303305e6eef0c318fa20), [`f0ac7421ff47b30be80828ce602867bdb3f15bec`](https://github.com/livekit/agents-js/commit/f0ac7421ff47b30be80828ce602867bdb3f15bec), [`a183e4283a73307cae7b444b8a350efea6ef9e06`](https://github.com/livekit/agents-js/commit/a183e4283a73307cae7b444b8a350efea6ef9e06), [`706729f9e76a05c6c98c408d09f47f66f6a316cf`](https://github.com/livekit/agents-js/commit/706729f9e76a05c6c98c408d09f47f66f6a316cf), [`dba15b13c27fc05b2477fb866c5e29bc381748c3`](https://github.com/livekit/agents-js/commit/dba15b13c27fc05b2477fb866c5e29bc381748c3), [`755fcf968efc0077346d56e8b829e9a4527c6e5e`](https://github.com/livekit/agents-js/commit/755fcf968efc0077346d56e8b829e9a4527c6e5e)]:
  - @livekit/agents@1.2.2

## 1.2.1

### Patch Changes

- Updated dependencies [[`0e28a1e0b885dd84485061da23f5a7376c86286d`](https://github.com/livekit/agents-js/commit/0e28a1e0b885dd84485061da23f5a7376c86286d), [`7ec35606b700b3005989f9b4ab146748fb8fc9e9`](https://github.com/livekit/agents-js/commit/7ec35606b700b3005989f9b4ab146748fb8fc9e9), [`832008b3feb3d00d3ac11796b8cf56426594e4dc`](https://github.com/livekit/agents-js/commit/832008b3feb3d00d3ac11796b8cf56426594e4dc), [`e157e8a27fa2e1c182fbf62ba7f8b70f0dcd2b74`](https://github.com/livekit/agents-js/commit/e157e8a27fa2e1c182fbf62ba7f8b70f0dcd2b74)]:
  - @livekit/agents@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [[`35f946934019816890728c18dac6b553fc22ef4e`](https://github.com/livekit/agents-js/commit/35f946934019816890728c18dac6b553fc22ef4e)]:
  - @livekit/agents@1.2.0

## 1.1.0

### Patch Changes

- Support Image Input for OpenAI realtime model - [#1094](https://github.com/livekit/agents-js/pull/1094) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`4a685bd86e209923f936590900d9b08535f149fa`](https://github.com/livekit/agents-js/commit/4a685bd86e209923f936590900d9b08535f149fa), [`a112bd120a7fe49770feffdaa1ce94694a1b3e9b`](https://github.com/livekit/agents-js/commit/a112bd120a7fe49770feffdaa1ce94694a1b3e9b), [`36820a7275fe7d10e5cc3807873ea9ee4e00dd18`](https://github.com/livekit/agents-js/commit/36820a7275fe7d10e5cc3807873ea9ee4e00dd18)]:
  - @livekit/agents@1.1.0

## 1.0.51

### Patch Changes

- Standardize LanguageCode handling - [#1120](https://github.com/livekit/agents-js/pull/1120) ([@toubatbrian](https://github.com/toubatbrian))

- Add OpenAI Response WebSocket API - [#1093](https://github.com/livekit/agents-js/pull/1093) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`967160f526ff92a166426701650789c328b2328b`](https://github.com/livekit/agents-js/commit/967160f526ff92a166426701650789c328b2328b), [`188bd0662d97ef23e096fefc3f9403b86ab3446b`](https://github.com/livekit/agents-js/commit/188bd0662d97ef23e096fefc3f9403b86ab3446b), [`60bd948e26893305b1fa871c51b85308a53f6967`](https://github.com/livekit/agents-js/commit/60bd948e26893305b1fa871c51b85308a53f6967)]:
  - @livekit/agents@1.0.51

## 1.0.50

### Patch Changes

- Updated dependencies [[`727086eeb1ac549d50e87e78b1363e49d96bcc34`](https://github.com/livekit/agents-js/commit/727086eeb1ac549d50e87e78b1363e49d96bcc34), [`77d48242660b12b8ce5b3748956368d3ea5ecb0f`](https://github.com/livekit/agents-js/commit/77d48242660b12b8ce5b3748956368d3ea5ecb0f)]:
  - @livekit/agents@1.0.50

## 1.0.49

### Patch Changes

- Add GPT-5.4 to inference OpenAIModels type - [#1105](https://github.com/livekit/agents-js/pull/1105) ([@Topherhindman](https://github.com/Topherhindman))

- Updated dependencies [[`22fc4e62091e49653532ba1a297137368a2c815e`](https://github.com/livekit/agents-js/commit/22fc4e62091e49653532ba1a297137368a2c815e), [`c7c18261f9d14476501dcdc900671a8ab973a81b`](https://github.com/livekit/agents-js/commit/c7c18261f9d14476501dcdc900671a8ab973a81b), [`3e0c6be2af335c4a972c8c772d92ccb3124b6de6`](https://github.com/livekit/agents-js/commit/3e0c6be2af335c4a972c8c772d92ccb3124b6de6), [`062c619d3cc332c19e369a2e21b999f891e3ffa6`](https://github.com/livekit/agents-js/commit/062c619d3cc332c19e369a2e21b999f891e3ffa6), [`8be0b19d7aa4e5bd897e2ae860a86ce025be0d28`](https://github.com/livekit/agents-js/commit/8be0b19d7aa4e5bd897e2ae860a86ce025be0d28), [`d52d6f462d03b757d1f60e0742eb3bedbc036953`](https://github.com/livekit/agents-js/commit/d52d6f462d03b757d1f60e0742eb3bedbc036953)]:
  - @livekit/agents@1.0.49

## 1.0.48

### Patch Changes

- supports string inputs for model parameter - [#1068](https://github.com/livekit/agents-js/pull/1068) ([@tinalenguyen](https://github.com/tinalenguyen))

- Updated dependencies [[`6934a9514aa545476c98ca99fe33d8a178dea1be`](https://github.com/livekit/agents-js/commit/6934a9514aa545476c98ca99fe33d8a178dea1be), [`b11c8631abe8c8471ddbe7954e1f9f0dee2aefab`](https://github.com/livekit/agents-js/commit/b11c8631abe8c8471ddbe7954e1f9f0dee2aefab)]:
  - @livekit/agents@1.0.48

## 1.0.47

### Patch Changes

- Implement AgentTask feature - [#1045](https://github.com/livekit/agents-js/pull/1045) ([@toubatbrian](https://github.com/toubatbrian))

- add openai responses api llm - [#958](https://github.com/livekit/agents-js/pull/958) ([@tinalenguyen](https://github.com/tinalenguyen))

- Ensure registered plugin versions stay up to date - [#1064](https://github.com/livekit/agents-js/pull/1064) ([@lukasIO](https://github.com/lukasIO))

- Updated dependencies [[`6ce09d5b583ae92e0fa3c162eb30851babffeb1f`](https://github.com/livekit/agents-js/commit/6ce09d5b583ae92e0fa3c162eb30851babffeb1f), [`923e35078f14b2515379bcc83be5a387450eadc9`](https://github.com/livekit/agents-js/commit/923e35078f14b2515379bcc83be5a387450eadc9), [`0df9dc43e83b5abfa5e0f16db09167a4037f1345`](https://github.com/livekit/agents-js/commit/0df9dc43e83b5abfa5e0f16db09167a4037f1345), [`b1f054ebeaa660ef2b10a10c0b3daf36893ddde5`](https://github.com/livekit/agents-js/commit/b1f054ebeaa660ef2b10a10c0b3daf36893ddde5)]:
  - @livekit/agents@1.0.47

## 1.0.46

### Patch Changes

- Updated dependencies [[`008aa63eb8c66e1c220145c7788a0276c87827a9`](https://github.com/livekit/agents-js/commit/008aa63eb8c66e1c220145c7788a0276c87827a9), [`9e5fa84475f304cd59b53b311a4a8c9c0f2a4964`](https://github.com/livekit/agents-js/commit/9e5fa84475f304cd59b53b311a4a8c9c0f2a4964), [`1d3ad8b9b99f16ce8fd3194669dab670d551395b`](https://github.com/livekit/agents-js/commit/1d3ad8b9b99f16ce8fd3194669dab670d551395b)]:
  - @livekit/agents@1.0.46

## 1.0.45

### Patch Changes

- Updated dependencies [[`cf3409507eff603242bfd80841687e265706e579`](https://github.com/livekit/agents-js/commit/cf3409507eff603242bfd80841687e265706e579), [`5c7af556a770ac786568673d723c496c35c4d42d`](https://github.com/livekit/agents-js/commit/5c7af556a770ac786568673d723c496c35c4d42d), [`f29d308b4d5f2bfa5c5d9b2e3f645aeb23519930`](https://github.com/livekit/agents-js/commit/f29d308b4d5f2bfa5c5d9b2e3f645aeb23519930), [`f79c7794dfe382e24291febc924955222f018e8b`](https://github.com/livekit/agents-js/commit/f79c7794dfe382e24291febc924955222f018e8b)]:
  - @livekit/agents@1.0.45

## 1.0.44

### Patch Changes

- Updated dependencies [[`4fb4f99e6cb36f5bf35c6395f5e38abd3c5e918f`](https://github.com/livekit/agents-js/commit/4fb4f99e6cb36f5bf35c6395f5e38abd3c5e918f), [`b1002e7dd7b23822222c7c6dae83d8a71cd9d895`](https://github.com/livekit/agents-js/commit/b1002e7dd7b23822222c7c6dae83d8a71cd9d895), [`edfe2d77bce55a62731fc57266a3666ca35dddff`](https://github.com/livekit/agents-js/commit/edfe2d77bce55a62731fc57266a3666ca35dddff)]:
  - @livekit/agents@1.0.44

## 1.0.43

### Patch Changes

- Updated dependencies [[`3a32addfe2240c46a9387accb6490b4575768f1b`](https://github.com/livekit/agents-js/commit/3a32addfe2240c46a9387accb6490b4575768f1b), [`1151c9d1492294580125542cab06b9fcab529a45`](https://github.com/livekit/agents-js/commit/1151c9d1492294580125542cab06b9fcab529a45), [`6fb3280141e7337cc8627bc46b44f8f70c32f744`](https://github.com/livekit/agents-js/commit/6fb3280141e7337cc8627bc46b44f8f70c32f744)]:
  - @livekit/agents@1.0.43

## 1.0.42

### Patch Changes

- fix(openai): skip apiKey check when client is provided in LLM and TTS constructors - [#1025](https://github.com/livekit/agents-js/pull/1025) ([@junuMoon](https://github.com/junuMoon))

  When using `LLM.withAzure()` or passing a custom client to `TTS`, the constructors were incorrectly requiring `OPENAI_API_KEY` even though a client was already provided. This fix skips the apiKey validation when a custom client is passed, matching the behavior fixed in RealtimeModel (PR #339).

- Updated dependencies [[`da55c62afc61301a9f3945ac8439995e512b51ea`](https://github.com/livekit/agents-js/commit/da55c62afc61301a9f3945ac8439995e512b51ea)]:
  - @livekit/agents@1.0.42

## 1.0.41

### Patch Changes

- Implement tts aligned transcripts - [#990](https://github.com/livekit/agents-js/pull/990) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`1305c301d4d2c1a6f3dc7835fb15ffd85fc345fd`](https://github.com/livekit/agents-js/commit/1305c301d4d2c1a6f3dc7835fb15ffd85fc345fd), [`efa8a4b701a7f115d4246b82bf200a3ece905636`](https://github.com/livekit/agents-js/commit/efa8a4b701a7f115d4246b82bf200a3ece905636), [`8f13d533e00fbba2bce013bf22a059990f3d13c7`](https://github.com/livekit/agents-js/commit/8f13d533e00fbba2bce013bf22a059990f3d13c7)]:
  - @livekit/agents@1.0.41

## 1.0.40

### Patch Changes

- Updated dependencies [[`f1a3a42ddef645de32bb73bcb72b8a86187381f3`](https://github.com/livekit/agents-js/commit/f1a3a42ddef645de32bb73bcb72b8a86187381f3), [`db4e2594d59d4400867c738d3cb4bd936d99e2bd`](https://github.com/livekit/agents-js/commit/db4e2594d59d4400867c738d3cb4bd936d99e2bd)]:
  - @livekit/agents@1.0.40

## 1.0.39

### Patch Changes

- Updated dependencies [[`ebfb82f257b66790caf6309ba7c3c93cbe93fa0d`](https://github.com/livekit/agents-js/commit/ebfb82f257b66790caf6309ba7c3c93cbe93fa0d), [`217eb7d315096d6f3a0804601292da43b4e9692e`](https://github.com/livekit/agents-js/commit/217eb7d315096d6f3a0804601292da43b4e9692e), [`15dd71be11711e953ca06e0d47da0a292def11d0`](https://github.com/livekit/agents-js/commit/15dd71be11711e953ca06e0d47da0a292def11d0), [`3544bfa972a4d7c7387c38b0b96aefa5e2b9a307`](https://github.com/livekit/agents-js/commit/3544bfa972a4d7c7387c38b0b96aefa5e2b9a307)]:
  - @livekit/agents@1.0.39

## 1.0.38

### Patch Changes

- Add aligned transcript support with word-level timing for STT plugins - [#984](https://github.com/livekit/agents-js/pull/984) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`44a0471681bf44eb49c0de7dc0448cd56adbb5a8`](https://github.com/livekit/agents-js/commit/44a0471681bf44eb49c0de7dc0448cd56adbb5a8), [`25df43af4969f0101eb98a30593a620b48d192a3`](https://github.com/livekit/agents-js/commit/25df43af4969f0101eb98a30593a620b48d192a3), [`989f16a8a0619ca75d96f3add1372d93552a828e`](https://github.com/livekit/agents-js/commit/989f16a8a0619ca75d96f3add1372d93552a828e)]:
  - @livekit/agents@1.0.38

## 1.0.37

### Patch Changes

- Updated dependencies [[`1d359674f588278b56add73e6d2e82d99a414b9b`](https://github.com/livekit/agents-js/commit/1d359674f588278b56add73e6d2e82d99a414b9b), [`396dc7d718c2c911c0035de8015dc4f88fc659bb`](https://github.com/livekit/agents-js/commit/396dc7d718c2c911c0035de8015dc4f88fc659bb)]:
  - @livekit/agents@1.0.37

## 1.0.36

### Patch Changes

- correct type assertions in livekitItemToOpenAIItem - [#981](https://github.com/livekit/agents-js/pull/981) ([@toubatbrian](https://github.com/toubatbrian))

- Fix OpenAI Realtime content types and audio truncation handling for restored sessions - [#977](https://github.com/livekit/agents-js/pull/977) ([@jjsquillante](https://github.com/jjsquillante))

- remove buggy resolveGeneration method that used wrong key lookup in openai realtime model - [#969](https://github.com/livekit/agents-js/pull/969) ([@toubatbrian](https://github.com/toubatbrian))

- use merged opts for OpenAI client initialization - [#971](https://github.com/livekit/agents-js/pull/971) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`92699c990e14d2ef4a55dafbcfd4ab46df7e8b35`](https://github.com/livekit/agents-js/commit/92699c990e14d2ef4a55dafbcfd4ab46df7e8b35), [`df523ab6d48663d697b6a654853284cf868cfc96`](https://github.com/livekit/agents-js/commit/df523ab6d48663d697b6a654853284cf868cfc96)]:
  - @livekit/agents@1.0.36

## 1.0.35

### Patch Changes

- Updated dependencies [[`6cb1a877777a918850f8cc73b7007fe6ff01db54`](https://github.com/livekit/agents-js/commit/6cb1a877777a918850f8cc73b7007fe6ff01db54), [`50a12aa6ca589aff31aaee21b3241a046750d324`](https://github.com/livekit/agents-js/commit/50a12aa6ca589aff31aaee21b3241a046750d324)]:
  - @livekit/agents@1.0.35

## 1.0.34

### Patch Changes

- resolve memory leaks in openai realtime api - [#955](https://github.com/livekit/agents-js/pull/955) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`0bf2a8ed8f88dc40301912613aabd119bdc40784`](https://github.com/livekit/agents-js/commit/0bf2a8ed8f88dc40301912613aabd119bdc40784), [`b9c7cb2299873ea15a4ab72b5c137102faf840eb`](https://github.com/livekit/agents-js/commit/b9c7cb2299873ea15a4ab72b5c137102faf840eb)]:
  - @livekit/agents@1.0.34

## 1.0.33

### Patch Changes

- Updated dependencies [[`66aceb44fc8dae016566d8ca1c5d0d1adc66820a`](https://github.com/livekit/agents-js/commit/66aceb44fc8dae016566d8ca1c5d0d1adc66820a)]:
  - @livekit/agents@1.0.33

## 1.0.32

### Patch Changes

- Support OpenAI realtime GA API - [#949](https://github.com/livekit/agents-js/pull/949) ([@toubatbrian](https://github.com/toubatbrian))

- fix realtime function call timestamps - [#946](https://github.com/livekit/agents-js/pull/946) ([@toubatbrian](https://github.com/toubatbrian))

- Add xai plugin and fix openai plugin for xai compatibility - [#929](https://github.com/livekit/agents-js/pull/929) ([@karlsonlee-livekit](https://github.com/karlsonlee-livekit))

- Updated dependencies [[`42fe53b88746baa71c80ab9b29fdf7a311cf266b`](https://github.com/livekit/agents-js/commit/42fe53b88746baa71c80ab9b29fdf7a311cf266b), [`79664cc302938e73589f32037f87f50f894a3057`](https://github.com/livekit/agents-js/commit/79664cc302938e73589f32037f87f50f894a3057), [`3b8fcd7b624642cf9d5331d0a209d7c2deba5dae`](https://github.com/livekit/agents-js/commit/3b8fcd7b624642cf9d5331d0a209d7c2deba5dae), [`0ff2d1a29737de4a842006ad88431f4978010bbc`](https://github.com/livekit/agents-js/commit/0ff2d1a29737de4a842006ad88431f4978010bbc), [`1fa10e11d7d1d8c781df52e8d1ddfede7bc27b42`](https://github.com/livekit/agents-js/commit/1fa10e11d7d1d8c781df52e8d1ddfede7bc27b42), [`3aaa8286c631da734d51a6e42217083be50f9568`](https://github.com/livekit/agents-js/commit/3aaa8286c631da734d51a6e42217083be50f9568), [`62e397b34367dab24b427b1a813ee525a98f0438`](https://github.com/livekit/agents-js/commit/62e397b34367dab24b427b1a813ee525a98f0438), [`0459da7663e553eef3aa58689f35bd1c0a756cb0`](https://github.com/livekit/agents-js/commit/0459da7663e553eef3aa58689f35bd1c0a756cb0), [`710688b9424b41d90c99ee0dc8e530a101d32526`](https://github.com/livekit/agents-js/commit/710688b9424b41d90c99ee0dc8e530a101d32526)]:
  - @livekit/agents@1.0.32

## 1.0.31

### Patch Changes

- Updated dependencies []:
  - @livekit/agents@1.0.31

## 1.0.30

### Patch Changes

- Updated dependencies []:
  - @livekit/agents@1.0.30

## 1.0.29

### Patch Changes

- Support thinking sound inside background audio player - [#915](https://github.com/livekit/agents-js/pull/915) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`6eeba4a36b13f7b7817bcc328d5d61f60a20312d`](https://github.com/livekit/agents-js/commit/6eeba4a36b13f7b7817bcc328d5d61f60a20312d), [`6115277e6ebfaba8df713cf1125b3bac9f4ba669`](https://github.com/livekit/agents-js/commit/6115277e6ebfaba8df713cf1125b3bac9f4ba669), [`f3d33453976d6447ebdf22f9d2d8783df76d7562`](https://github.com/livekit/agents-js/commit/f3d33453976d6447ebdf22f9d2d8783df76d7562)]:
  - @livekit/agents@1.0.29

## 1.0.28

### Patch Changes

- Updated dependencies []:
  - @livekit/agents@1.0.28

## 1.0.27

### Patch Changes

- Sync all package versions - [#900](https://github.com/livekit/agents-js/pull/900) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`714c1a9f73d03a83ee25f7b6d3bd6727070030ae`](https://github.com/livekit/agents-js/commit/714c1a9f73d03a83ee25f7b6d3bd6727070030ae)]:
  - @livekit/agents@1.0.27

## 1.0.26

### Patch Changes

- Improve TTS resource cleanup - [#893](https://github.com/livekit/agents-js/pull/893) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`78a0d217b783c9467e68c24752d01b9c806b9280`](https://github.com/livekit/agents-js/commit/78a0d217b783c9467e68c24752d01b9c806b9280), [`78a0d217b783c9467e68c24752d01b9c806b9280`](https://github.com/livekit/agents-js/commit/78a0d217b783c9467e68c24752d01b9c806b9280)]:
  - @livekit/agents@1.0.26

## 1.0.25

### Patch Changes

- Implemented close() in openai TTS - [#883](https://github.com/livekit/agents-js/pull/883) ([@KrishnaShuk](https://github.com/KrishnaShuk))

- Updated dependencies [[`6b94d1a1b50d3a4e96443b21979ddad415ac7b6e`](https://github.com/livekit/agents-js/commit/6b94d1a1b50d3a4e96443b21979ddad415ac7b6e), [`e590012fda5a32e86c183d06d9ff5a5810ad688a`](https://github.com/livekit/agents-js/commit/e590012fda5a32e86c183d06d9ff5a5810ad688a), [`40aa678d7cbd63b97215ced99e700b286c971ff0`](https://github.com/livekit/agents-js/commit/40aa678d7cbd63b97215ced99e700b286c971ff0), [`3a0872e730179fe1dbcc3a446d92480611270992`](https://github.com/livekit/agents-js/commit/3a0872e730179fe1dbcc3a446d92480611270992), [`c7ea84ec3ee9cd132b8e3a7bd7cca3040ae420dc`](https://github.com/livekit/agents-js/commit/c7ea84ec3ee9cd132b8e3a7bd7cca3040ae420dc), [`a21eb72d7ca452489353ef42f8e2922d2b6047a2`](https://github.com/livekit/agents-js/commit/a21eb72d7ca452489353ef42f8e2922d2b6047a2), [`6b94d1a1b50d3a4e96443b21979ddad415ac7b6e`](https://github.com/livekit/agents-js/commit/6b94d1a1b50d3a4e96443b21979ddad415ac7b6e)]:
  - @livekit/agents@1.0.25

## 1.0.24

### Patch Changes

- Updated dependencies [[`a1f71249c9d5106481d4a4635218917f46029d0f`](https://github.com/livekit/agents-js/commit/a1f71249c9d5106481d4a4635218917f46029d0f)]:
  - @livekit/agents@1.0.24

## 1.0.23

### Patch Changes

- Implement robust close() cleanup for openAI STT/TTS plugins using AbortController to prevent resource leaks. - [#874](https://github.com/livekit/agents-js/pull/874) ([@KrishnaShuk](https://github.com/KrishnaShuk))

- Updated dependencies [[`33ca7ad3bef1c941988667b95f7f8b908182cef9`](https://github.com/livekit/agents-js/commit/33ca7ad3bef1c941988667b95f7f8b908182cef9), [`b1ba4de94c48b520f145e9f6805ed1f0f64630e5`](https://github.com/livekit/agents-js/commit/b1ba4de94c48b520f145e9f6805ed1f0f64630e5), [`97d066fbcd6bbc525567dbb68c5ce1e8e3755ac6`](https://github.com/livekit/agents-js/commit/97d066fbcd6bbc525567dbb68c5ce1e8e3755ac6), [`705b88690d3949b84b95677f324f3afa52a557df`](https://github.com/livekit/agents-js/commit/705b88690d3949b84b95677f324f3afa52a557df)]:
  - @livekit/agents@1.0.23

## 1.0.22

### Patch Changes

- Updated dependencies [[`aed026cfb2109ae6df5624f855b51e1023f87934`](https://github.com/livekit/agents-js/commit/aed026cfb2109ae6df5624f855b51e1023f87934), [`b4f2392f720498f355e1f535eb14b9c79229244b`](https://github.com/livekit/agents-js/commit/b4f2392f720498f355e1f535eb14b9c79229244b)]:
  - @livekit/agents@1.0.22

## 1.0.21

### Patch Changes

- Add OVHcloud AI Endpoints provider - [#854](https://github.com/livekit/agents-js/pull/854) ([@eliasto](https://github.com/eliasto))

- Updated dependencies [[`a6d39c6d9201447dab154ea2232bf29c2cc3d681`](https://github.com/livekit/agents-js/commit/a6d39c6d9201447dab154ea2232bf29c2cc3d681), [`4fb96ba83de19360d7d2922eec5dac52ba9a0833`](https://github.com/livekit/agents-js/commit/4fb96ba83de19360d7d2922eec5dac52ba9a0833)]:
  - @livekit/agents@1.0.21

## 1.0.20

### Patch Changes

- Updated dependencies [[`b0f5cce8fcb718eba1a347ed5e66a03a8fd6e281`](https://github.com/livekit/agents-js/commit/b0f5cce8fcb718eba1a347ed5e66a03a8fd6e281), [`01f9ad3b8af8cc485e9f405ec5772c1469e624a3`](https://github.com/livekit/agents-js/commit/01f9ad3b8af8cc485e9f405ec5772c1469e624a3)]:
  - @livekit/agents@1.0.20

## 1.0.19

### Patch Changes

- Updated dependencies [[`16020f1c15d33f51cb184298e049b6e037f60b87`](https://github.com/livekit/agents-js/commit/16020f1c15d33f51cb184298e049b6e037f60b87)]:
  - @livekit/agents@1.0.19

## 1.0.18

### Patch Changes

- bump openai to 6.x - [#813](https://github.com/livekit/agents-js/pull/813) ([@toubatbrian](https://github.com/toubatbrian))

- Support openai half-duplex mode (audio in -> text out -> custom TTS model) - [#814](https://github.com/livekit/agents-js/pull/814) ([@toubatbrian](https://github.com/toubatbrian))

- Support strict tool schema for openai-competible model - [#816](https://github.com/livekit/agents-js/pull/816) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`b10503d62b9b64dfe24f5c79a7e3ef6cc337393d`](https://github.com/livekit/agents-js/commit/b10503d62b9b64dfe24f5c79a7e3ef6cc337393d), [`2335196b0f19404d7094bcdcf2fe1c8bdedfd0d5`](https://github.com/livekit/agents-js/commit/2335196b0f19404d7094bcdcf2fe1c8bdedfd0d5), [`9a58cd39076ae3bb33403c9a512a804ff2cee51e`](https://github.com/livekit/agents-js/commit/9a58cd39076ae3bb33403c9a512a804ff2cee51e), [`21b25dc45cb2271de751ed93a22bff84e1c455a9`](https://github.com/livekit/agents-js/commit/21b25dc45cb2271de751ed93a22bff84e1c455a9)]:
  - @livekit/agents@1.0.18

## 1.0.17

### Patch Changes

- Updated dependencies [[`eb3d6ab46dd533544a59e616a2e0db18e5a10421`](https://github.com/livekit/agents-js/commit/eb3d6ab46dd533544a59e616a2e0db18e5a10421)]:
  - @livekit/agents@1.0.17

## 1.0.16

### Patch Changes

- use semantic vad as realtime api's default turn detection - [#802](https://github.com/livekit/agents-js/pull/802) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`c54c21e55f65ec3fbeacf1d3555a21982e914337`](https://github.com/livekit/agents-js/commit/c54c21e55f65ec3fbeacf1d3555a21982e914337), [`ac8214d5e13f53bf68fac5195dd4e01a6d05c4de`](https://github.com/livekit/agents-js/commit/ac8214d5e13f53bf68fac5195dd4e01a6d05c4de)]:
  - @livekit/agents@1.0.16

## 1.0.15

### Patch Changes

- Updated dependencies [[`9cdc59edd0321c69538698eb8b9c129f41728a65`](https://github.com/livekit/agents-js/commit/9cdc59edd0321c69538698eb8b9c129f41728a65), [`9b50d8829ff38d9795f7d8912749cb7fc5b0b2ae`](https://github.com/livekit/agents-js/commit/9b50d8829ff38d9795f7d8912749cb7fc5b0b2ae)]:
  - @livekit/agents@1.0.15

## 1.0.14

### Patch Changes

- Updated dependencies [[`a918f0d640013d90c245752f827ea107841f4f82`](https://github.com/livekit/agents-js/commit/a918f0d640013d90c245752f827ea107841f4f82)]:
  - @livekit/agents@1.0.14

## 1.0.13

### Patch Changes

- Updated dependencies [[`ac1db651e9d313799e0d67642c05dff25ea0d0a5`](https://github.com/livekit/agents-js/commit/ac1db651e9d313799e0d67642c05dff25ea0d0a5), [`e1a5eb333c356f444d57b7382d065ed06f6384f7`](https://github.com/livekit/agents-js/commit/e1a5eb333c356f444d57b7382d065ed06f6384f7)]:
  - @livekit/agents@1.0.13

## 1.0.12

### Patch Changes

- Updated dependencies [[`68d4df42c4be11e0e3dbb5836ff435f30f99396e`](https://github.com/livekit/agents-js/commit/68d4df42c4be11e0e3dbb5836ff435f30f99396e), [`f42b63eb91f56c6f3838a39c86e1d7c1b0150e87`](https://github.com/livekit/agents-js/commit/f42b63eb91f56c6f3838a39c86e1d7c1b0150e87)]:
  - @livekit/agents@1.0.12

## 1.0.11

### Patch Changes

- Convert and rename all time-based metric fields to \*Ms variants - [#765](https://github.com/livekit/agents-js/pull/765) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`5358bb8308ebb350fe0f4f99834772715a9f0e0a`](https://github.com/livekit/agents-js/commit/5358bb8308ebb350fe0f4f99834772715a9f0e0a), [`7817d7964a7babb4dc6ed777ca5476647513b1e3`](https://github.com/livekit/agents-js/commit/7817d7964a7babb4dc6ed777ca5476647513b1e3), [`3549f1a65da3ffc2033ea473540fc1282224a12a`](https://github.com/livekit/agents-js/commit/3549f1a65da3ffc2033ea473540fc1282224a12a)]:
  - @livekit/agents@1.0.11

## 1.0.10

### Patch Changes

- Updated dependencies [[`25b20308cdff0118c0fb07abbf5bb19e1d4be1e3`](https://github.com/livekit/agents-js/commit/25b20308cdff0118c0fb07abbf5bb19e1d4be1e3)]:
  - @livekit/agents@1.0.10

## 1.0.9

### Patch Changes

- Updated dependencies [[`d000bafbdeb0004d874acb2f2e6c6f8bc045d7f2`](https://github.com/livekit/agents-js/commit/d000bafbdeb0004d874acb2f2e6c6f8bc045d7f2)]:
  - @livekit/agents@1.0.9

## 1.0.8

### Patch Changes

- Updated dependencies [[`4627059d74346ac07282dcc8d02a68b1355b6741`](https://github.com/livekit/agents-js/commit/4627059d74346ac07282dcc8d02a68b1355b6741)]:
  - @livekit/agents@1.0.8

## 1.0.7

### Patch Changes

- update debug logs to be enabled by env variable - [#734](https://github.com/livekit/agents-js/pull/734) ([@toubatbrian](https://github.com/toubatbrian))

- Update LLM inference gateway model names - [#742](https://github.com/livekit/agents-js/pull/742) ([@toubatbrian](https://github.com/toubatbrian))

- Add LiveKit gateway model integrations - [#734](https://github.com/livekit/agents-js/pull/734) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`b1c835817e0abec4cdc468cbd4e37fdd4635dde5`](https://github.com/livekit/agents-js/commit/b1c835817e0abec4cdc468cbd4e37fdd4635dde5), [`5f39a0c68d407fca2b9f46feb438dad47939d4fb`](https://github.com/livekit/agents-js/commit/5f39a0c68d407fca2b9f46feb438dad47939d4fb), [`e43a6a190b2e48ea0674c78e0ee7ed7cd9bdc5b9`](https://github.com/livekit/agents-js/commit/e43a6a190b2e48ea0674c78e0ee7ed7cd9bdc5b9), [`fd484279234edd83d7f1c0efb536f2a5a73c2846`](https://github.com/livekit/agents-js/commit/fd484279234edd83d7f1c0efb536f2a5a73c2846), [`435aade03993ad04db07d72114b8beaca1ffdc26`](https://github.com/livekit/agents-js/commit/435aade03993ad04db07d72114b8beaca1ffdc26), [`d162565191c7d42f087cecbd07ab92af6bbfaef8`](https://github.com/livekit/agents-js/commit/d162565191c7d42f087cecbd07ab92af6bbfaef8)]:
  - @livekit/agents@1.0.7

## 1.0.6

### Patch Changes

- Updated dependencies [[`9dd8641a13cc971866c4683a9122b426927af7c1`](https://github.com/livekit/agents-js/commit/9dd8641a13cc971866c4683a9122b426927af7c1)]:
  - @livekit/agents@1.0.6

## 1.0.5

### Patch Changes

- Updated dependencies [[`2b751812950e7d9075049ca643f63ebf153e48b2`](https://github.com/livekit/agents-js/commit/2b751812950e7d9075049ca643f63ebf153e48b2)]:
  - @livekit/agents@1.0.5

## 1.0.4

### Patch Changes

- Updated dependencies [[`3b49909cc0e4288d87bb344010837bec97bdde66`](https://github.com/livekit/agents-js/commit/3b49909cc0e4288d87bb344010837bec97bdde66), [`9006870c23136cfd6f173be3b689ab18b3295314`](https://github.com/livekit/agents-js/commit/9006870c23136cfd6f173be3b689ab18b3295314), [`2f0b4d8a482f36ad17195cbc62e1ed266efb96d3`](https://github.com/livekit/agents-js/commit/2f0b4d8a482f36ad17195cbc62e1ed266efb96d3)]:
  - @livekit/agents@1.0.4

## 1.0.3

### Patch Changes

- fix(openai/realtime): emit generation_created once to prevent stream lock - [#682](https://github.com/livekit/agents-js/pull/682) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`790e82f20e9b55c92c4b692018619d1d52cfbb6f`](https://github.com/livekit/agents-js/commit/790e82f20e9b55c92c4b692018619d1d52cfbb6f), [`d650e3058f446d8e883db20aaa5f85c4a99a7f04`](https://github.com/livekit/agents-js/commit/d650e3058f446d8e883db20aaa5f85c4a99a7f04)]:
  - @livekit/agents@1.0.3

## 1.0.2

### Patch Changes

- Make gpt-realtime and marin default model and voice - [#677](https://github.com/livekit/agents-js/pull/677) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`323a08c1dd8fb1fdc7aec11f7351d86bc6975815`](https://github.com/livekit/agents-js/commit/323a08c1dd8fb1fdc7aec11f7351d86bc6975815), [`52caa7bdc399524e5e44d1a9711c830e2061852f`](https://github.com/livekit/agents-js/commit/52caa7bdc399524e5e44d1a9711c830e2061852f), [`806d4bc8a5ee2c33ea4c71e46865fcf90b77d445`](https://github.com/livekit/agents-js/commit/806d4bc8a5ee2c33ea4c71e46865fcf90b77d445), [`45424482137a7cb60ab8ec79e40a83da4e0d8856`](https://github.com/livekit/agents-js/commit/45424482137a7cb60ab8ec79e40a83da4e0d8856), [`79089e4515a2082799335bbefb6897d201876986`](https://github.com/livekit/agents-js/commit/79089e4515a2082799335bbefb6897d201876986), [`b70c72bd2657556db8c1cb7518b3085401f04376`](https://github.com/livekit/agents-js/commit/b70c72bd2657556db8c1cb7518b3085401f04376)]:
  - @livekit/agents@1.0.2

## 1.0.1

### Patch Changes

- fix sharpe package version - [#661](https://github.com/livekit/agents-js/pull/661) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Updated dependencies [[`fa329b4d39e87cdb177017b86a5be5fee208c0e9`](https://github.com/livekit/agents-js/commit/fa329b4d39e87cdb177017b86a5be5fee208c0e9)]:
  - @livekit/agents@1.0.1

## 1.0.0

### Major Changes

- Release @livekit/agents and all plugins to version 1.0.0 - [#626](https://github.com/livekit/agents-js/pull/626) ([@toubatbrian](https://github.com/toubatbrian))

### Patch Changes

- Fix monorepo dependencies - [#634](https://github.com/livekit/agents-js/pull/634) ([@lukasIO](https://github.com/lukasIO))

- fix ctrl c logs - [#656](https://github.com/livekit/agents-js/pull/656) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- fix google LLM and gemini realtime - [#646](https://github.com/livekit/agents-js/pull/646) ([@toubatbrian](https://github.com/toubatbrian))

- pin onnxruntime to 1.21.1 - [#639](https://github.com/livekit/agents-js/pull/639) ([@toubatbrian](https://github.com/toubatbrian))

- update logs - [#643](https://github.com/livekit/agents-js/pull/643) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Remove @jsr dependencies - [#630](https://github.com/livekit/agents-js/pull/630) ([@lukasIO](https://github.com/lukasIO))

- fix: avoid masquerading types as mjs - [#434](https://github.com/livekit/agents-js/pull/434) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- pin onnxruntime to be 1.21.0 aligned with deps in huggingface transformers.js - [#638](https://github.com/livekit/agents-js/pull/638) ([@toubatbrian](https://github.com/toubatbrian))

- fix nuphonic plugin - [#645](https://github.com/livekit/agents-js/pull/645) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Updated dependencies [[`d2680831e197f9dd4a11e7b14fe98fc9aa1b549c`](https://github.com/livekit/agents-js/commit/d2680831e197f9dd4a11e7b14fe98fc9aa1b549c), [`1483b1cafa91300e3871a63cc01814ba9f462a85`](https://github.com/livekit/agents-js/commit/1483b1cafa91300e3871a63cc01814ba9f462a85), [`136b243b1bc6303509b8684352a04bf63a7ed598`](https://github.com/livekit/agents-js/commit/136b243b1bc6303509b8684352a04bf63a7ed598), [`20facf48a5c8d1bb5eb812bbb67b8840480158fc`](https://github.com/livekit/agents-js/commit/20facf48a5c8d1bb5eb812bbb67b8840480158fc), [`223a73c4dfea2275923024279729f3d13770d1d6`](https://github.com/livekit/agents-js/commit/223a73c4dfea2275923024279729f3d13770d1d6), [`9f481ac163445bcaf3609fdf9abc132af27f43e4`](https://github.com/livekit/agents-js/commit/9f481ac163445bcaf3609fdf9abc132af27f43e4), [`f7b2d32966129eaac266f180b860406c07118c8a`](https://github.com/livekit/agents-js/commit/f7b2d32966129eaac266f180b860406c07118c8a), [`57cf6eefb5fe6ff65c4af88a719282d60382e94a`](https://github.com/livekit/agents-js/commit/57cf6eefb5fe6ff65c4af88a719282d60382e94a), [`d67ef6daad137599c565cf1aa924954167d83ebf`](https://github.com/livekit/agents-js/commit/d67ef6daad137599c565cf1aa924954167d83ebf), [`f4afeb40bb005c103b3c33c6aa011cde2e29f729`](https://github.com/livekit/agents-js/commit/f4afeb40bb005c103b3c33c6aa011cde2e29f729), [`21e81a01e66c0f12d4ab6e1324c7be118ff013ae`](https://github.com/livekit/agents-js/commit/21e81a01e66c0f12d4ab6e1324c7be118ff013ae)]:
  - @livekit/agents@1.0.0

## 1.0.0-next.7

### Patch Changes

- fix ctrl c logs - [#656](https://github.com/livekit/agents-js/pull/656) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Updated dependencies [[`136b243b1bc6303509b8684352a04bf63a7ed598`](https://github.com/livekit/agents-js/commit/136b243b1bc6303509b8684352a04bf63a7ed598)]:
  - @livekit/agents@1.0.0-next.7

## 1.0.0-next.6

### Patch Changes

- fix google LLM and gemini realtime - [#646](https://github.com/livekit/agents-js/pull/646) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`20facf48a5c8d1bb5eb812bbb67b8840480158fc`](https://github.com/livekit/agents-js/commit/20facf48a5c8d1bb5eb812bbb67b8840480158fc)]:
  - @livekit/agents@1.0.0-next.6

## 1.0.0-next.5

### Patch Changes

- update logs - [#643](https://github.com/livekit/agents-js/pull/643) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- fix nuphonic plugin - [#645](https://github.com/livekit/agents-js/pull/645) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Updated dependencies [[`9f481ac163445bcaf3609fdf9abc132af27f43e4`](https://github.com/livekit/agents-js/commit/9f481ac163445bcaf3609fdf9abc132af27f43e4), [`21e81a01e66c0f12d4ab6e1324c7be118ff013ae`](https://github.com/livekit/agents-js/commit/21e81a01e66c0f12d4ab6e1324c7be118ff013ae)]:
  - @livekit/agents@1.0.0-next.5

## 1.0.0-next.4

### Patch Changes

- pin onnxruntime to 1.21.1 - [#639](https://github.com/livekit/agents-js/pull/639) ([@toubatbrian](https://github.com/toubatbrian))

- Updated dependencies [[`223a73c4dfea2275923024279729f3d13770d1d6`](https://github.com/livekit/agents-js/commit/223a73c4dfea2275923024279729f3d13770d1d6)]:
  - @livekit/agents@1.0.0-next.4

## 1.0.0-next.3

### Patch Changes

- pin onnxruntime to be 1.21.0 aligned with deps in huggingface transformers.js

- Updated dependencies []:
  - @livekit/agents@1.0.0-next.3

## 1.0.0-next.2

### Patch Changes

- Fix monorepo dependencies - [#634](https://github.com/livekit/agents-js/pull/634) ([@lukasIO](https://github.com/lukasIO))

- Updated dependencies [[`1483b1cafa91300e3871a63cc01814ba9f462a85`](https://github.com/livekit/agents-js/commit/1483b1cafa91300e3871a63cc01814ba9f462a85)]:
  - @livekit/agents@1.0.0-next.2

## 1.0.0-next.1

### Patch Changes

- Remove @jsr dependencies - [`9876876fa53c818fc3bef5e707baf5ff3c74262a`](https://github.com/livekit/agents-js/commit/9876876fa53c818fc3bef5e707baf5ff3c74262a) ([@lukasIO](https://github.com/lukasIO))

- Updated dependencies [[`9876876fa53c818fc3bef5e707baf5ff3c74262a`](https://github.com/livekit/agents-js/commit/9876876fa53c818fc3bef5e707baf5ff3c74262a)]:
  - @livekit/agents@1.0.0-next.1

## 1.0.0-next.0

### Major Changes

- Release @livekit/agents and all plugins to version 1.0.0 - [#626](https://github.com/livekit/agents-js/pull/626) ([@toubatbrian](https://github.com/toubatbrian))

### Patch Changes

- fix: avoid masquerading types as mjs - [#434](https://github.com/livekit/agents-js/pull/434) ([@Shubhrakanti](https://github.com/Shubhrakanti))

- Updated dependencies [[`d2680831e197f9dd4a11e7b14fe98fc9aa1b549c`](https://github.com/livekit/agents-js/commit/d2680831e197f9dd4a11e7b14fe98fc9aa1b549c), [`57cf6eefb5fe6ff65c4af88a719282d60382e94a`](https://github.com/livekit/agents-js/commit/57cf6eefb5fe6ff65c4af88a719282d60382e94a), [`d67ef6daad137599c565cf1aa924954167d83ebf`](https://github.com/livekit/agents-js/commit/d67ef6daad137599c565cf1aa924954167d83ebf)]:
  - @livekit/agents@1.0.0-next.0

## 0.9.1

### Patch Changes

- ignore apiKey if isAzure & entraToken - [#339](https://github.com/livekit/agents-js/pull/339) ([@nbsp](https://github.com/nbsp))

- feat(openai): add new TTS model and voices, include optional instruct… - [#351](https://github.com/livekit/agents-js/pull/351) ([@tomc98](https://github.com/tomc98))

- Updated dependencies [[`d44445934cc291df987013068f5c43491634dfa1`](https://github.com/livekit/agents-js/commit/d44445934cc291df987013068f5c43491634dfa1), [`a7350c92f8968e0fd833e7679a607eaf9a1d7e7f`](https://github.com/livekit/agents-js/commit/a7350c92f8968e0fd833e7679a607eaf9a1d7e7f), [`2dcfeab76ace2e1851993771d769ebcb7c188144`](https://github.com/livekit/agents-js/commit/2dcfeab76ace2e1851993771d769ebcb7c188144), [`2bb936c55233ac0747582a5045caa595c6338651`](https://github.com/livekit/agents-js/commit/2bb936c55233ac0747582a5045caa595c6338651)]:
  - @livekit/agents@0.7.2

## 0.9.0

### Minor Changes

- Narrow tools inventory per session update - [#93](https://github.com/livekit/agents-js/pull/93) ([@tillkolter](https://github.com/tillkolter))

### Patch Changes

- Updated dependencies [[`724c02bb7a91c27d6c8daf961842fb9f0934770c`](https://github.com/livekit/agents-js/commit/724c02bb7a91c27d6c8daf961842fb9f0934770c), [`7398cffad62b17c79b5fe2f0ca4e99e548560367`](https://github.com/livekit/agents-js/commit/7398cffad62b17c79b5fe2f0ca4e99e548560367), [`6ed0c90d1bab013854c416768b10ef96f3227d68`](https://github.com/livekit/agents-js/commit/6ed0c90d1bab013854c416768b10ef96f3227d68), [`33c241960f0e8f325f534d2406f42148a4486b5a`](https://github.com/livekit/agents-js/commit/33c241960f0e8f325f534d2406f42148a4486b5a)]:
  - @livekit/agents@0.7.1

## 0.8.2

### Patch Changes

- fix feeding null LLM input - [#296](https://github.com/livekit/agents-js/pull/296) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`4681792123ebf7eb6f75d89efe32ec11cb1ee179`](https://github.com/livekit/agents-js/commit/4681792123ebf7eb6f75d89efe32ec11cb1ee179), [`3e1b2d0fd07a5fab53bf20c151faad3fd9bfa77d`](https://github.com/livekit/agents-js/commit/3e1b2d0fd07a5fab53bf20c151faad3fd9bfa77d), [`b0fa6007372dc798e222487e87f7b80f1a64ac4e`](https://github.com/livekit/agents-js/commit/b0fa6007372dc798e222487e87f7b80f1a64ac4e), [`c2794335d5395744e9ba0c6691a4ff6bb7c28e40`](https://github.com/livekit/agents-js/commit/c2794335d5395744e9ba0c6691a4ff6bb7c28e40), [`a3d025047e62d89e935b878502735a0768076d7c`](https://github.com/livekit/agents-js/commit/a3d025047e62d89e935b878502735a0768076d7c), [`629c737098b6b6636356527bbe8a4e81d8b6f047`](https://github.com/livekit/agents-js/commit/629c737098b6b6636356527bbe8a4e81d8b6f047)]:
  - @livekit/agents@0.7.0

## 0.8.1

### Patch Changes

- update rtc-node to 0.13.2 to fix issue with e2ee - [#258](https://github.com/livekit/agents-js/pull/258) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`dedb1cf139c8af4ce8709c86440c818157f5b475`](https://github.com/livekit/agents-js/commit/dedb1cf139c8af4ce8709c86440c818157f5b475), [`f3258b948539406213c15f8e817449b2588cde84`](https://github.com/livekit/agents-js/commit/f3258b948539406213c15f8e817449b2588cde84)]:
  - @livekit/agents@0.6.2

## 0.8.0

### Minor Changes

- Add support for OpenAI Whisper STT prompt parameter - [#239](https://github.com/livekit/agents-js/pull/239) ([@FlorDonnaSanders](https://github.com/FlorDonnaSanders))

### Patch Changes

- re-request audio response in multimodal agent when text is given - [#243](https://github.com/livekit/agents-js/pull/243) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`4a66a82fc2fd0a25e30bdaa0bd095804c65ee101`](https://github.com/livekit/agents-js/commit/4a66a82fc2fd0a25e30bdaa0bd095804c65ee101), [`01aaa85445bbb8f30afe9c16360afb5a45c38e9e`](https://github.com/livekit/agents-js/commit/01aaa85445bbb8f30afe9c16360afb5a45c38e9e), [`4b7504654c73d9111d39e90d325d5f660b2c8ad9`](https://github.com/livekit/agents-js/commit/4b7504654c73d9111d39e90d325d5f660b2c8ad9)]:
  - @livekit/agents@0.6.1

## 0.7.3

### Patch Changes

- fix multiple function calls not firing - [#227](https://github.com/livekit/agents-js/pull/227) ([@nbsp](https://github.com/nbsp))

- fix(tts): add missing crypto import to OpenAI tts - [#227](https://github.com/livekit/agents-js/pull/227) ([@nbsp](https://github.com/nbsp))

- groq: add support for llama 3.3 70b - [#227](https://github.com/livekit/agents-js/pull/227) ([@nbsp](https://github.com/nbsp))

- add metrics monitoring - [#227](https://github.com/livekit/agents-js/pull/227) ([@nbsp](https://github.com/nbsp))

- add testutils, tests for oai, 11labs - [#227](https://github.com/livekit/agents-js/pull/227) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0), [`ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0`](https://github.com/livekit/agents-js/commit/ab0b7e81b12c8fcfea35accff8fd72f5cf6c43b0)]:
  - @livekit/agents@0.6.0

## 0.7.2

### Patch Changes

- fix(tts): add missing crypto import to OpenAI tts - [#219](https://github.com/livekit/agents-js/pull/219) ([@nbsp](https://github.com/nbsp))

- groq: add support for llama 3.3 70b - [#219](https://github.com/livekit/agents-js/pull/219) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`9e15430387406e59947ef19974ed71b2fc766107`](https://github.com/livekit/agents-js/commit/9e15430387406e59947ef19974ed71b2fc766107)]:
  - @livekit/agents@0.5.2

## 0.7.1

### Patch Changes

- fix multiple function calls not firing - [#206](https://github.com/livekit/agents-js/pull/206) ([@nbsp](https://github.com/nbsp))

- add testutils, tests for oai, 11labs - [#206](https://github.com/livekit/agents-js/pull/206) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`67bad88bb59328fac03320e88c245871005ccc05`](https://github.com/livekit/agents-js/commit/67bad88bb59328fac03320e88c245871005ccc05), [`beb141f7de380d5a938347a2eda76d56f706333c`](https://github.com/livekit/agents-js/commit/beb141f7de380d5a938347a2eda76d56f706333c), [`8fa2b176bb6bdeba34430d59b23024d935f77453`](https://github.com/livekit/agents-js/commit/8fa2b176bb6bdeba34430d59b23024d935f77453)]:
  - @livekit/agents@0.5.1

## 0.7.0

### Minor Changes

- support native CommonJS - [#187](https://github.com/livekit/agents-js/pull/187) ([@nbsp](https://github.com/nbsp))

### Patch Changes

- chore(treewide): add READMEs for npmjs.com - [#187](https://github.com/livekit/agents-js/pull/187) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`9c9b73d3b9d3ed7b8ce071470492991dcd21d546`](https://github.com/livekit/agents-js/commit/9c9b73d3b9d3ed7b8ce071470492991dcd21d546), [`9c9b73d3b9d3ed7b8ce071470492991dcd21d546`](https://github.com/livekit/agents-js/commit/9c9b73d3b9d3ed7b8ce071470492991dcd21d546), [`9c9b73d3b9d3ed7b8ce071470492991dcd21d546`](https://github.com/livekit/agents-js/commit/9c9b73d3b9d3ed7b8ce071470492991dcd21d546)]:
  - @livekit/agents@0.5.0

## 0.6.1

### Patch Changes

- Add missing package info - [#172](https://github.com/livekit/agents-js/pull/172) ([@lukasIO](https://github.com/lukasIO))

- add new OpenAI realtime voices - [#174](https://github.com/livekit/agents-js/pull/174) ([@bcherry](https://github.com/bcherry))

- Updated dependencies [[`ad3c34823fc1955a4274e912ef0587d9b7f2218d`](https://github.com/livekit/agents-js/commit/ad3c34823fc1955a4274e912ef0587d9b7f2218d), [`1d74e20a0337e548af2cb87b64e131907648cc06`](https://github.com/livekit/agents-js/commit/1d74e20a0337e548af2cb87b64e131907648cc06), [`4aaec04857c623fef75ac6800fc9a078efdd4391`](https://github.com/livekit/agents-js/commit/4aaec04857c623fef75ac6800fc9a078efdd4391), [`4aaec04857c623fef75ac6800fc9a078efdd4391`](https://github.com/livekit/agents-js/commit/4aaec04857c623fef75ac6800fc9a078efdd4391)]:
  - @livekit/agents@0.4.6

## 0.6.0

### Minor Changes

- Emit events for response text delta and done - [#160](https://github.com/livekit/agents-js/pull/160) ([@danielmahon](https://github.com/danielmahon))

### Patch Changes

- Use peer dependencies for @livekit/rtc-node and @livekit/agents - [#170](https://github.com/livekit/agents-js/pull/170) ([@lukasIO](https://github.com/lukasIO))

- chore(tsconfig): enable `noUncheckedIndexedAccess` - [#168](https://github.com/livekit/agents-js/pull/168) ([@nbsp](https://github.com/nbsp))

- feat(openai): allow raw JSON function parameters - [#146](https://github.com/livekit/agents-js/pull/146) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`f5dc9896a9eec2ba1e703d7209936bcc22d46b33`](https://github.com/livekit/agents-js/commit/f5dc9896a9eec2ba1e703d7209936bcc22d46b33), [`141519068094ca72f0fa86c4ee829ab3746bc02f`](https://github.com/livekit/agents-js/commit/141519068094ca72f0fa86c4ee829ab3746bc02f), [`6bff3b030063b2e851946b90ad9e7d981a46e2aa`](https://github.com/livekit/agents-js/commit/6bff3b030063b2e851946b90ad9e7d981a46e2aa), [`b719e7d5ffa37b541b219cd05c631483480e2103`](https://github.com/livekit/agents-js/commit/b719e7d5ffa37b541b219cd05c631483480e2103), [`1558b9bc4ed8ddc1c6b552875549a4fb96ec3802`](https://github.com/livekit/agents-js/commit/1558b9bc4ed8ddc1c6b552875549a4fb96ec3802)]:
  - @livekit/agents@0.4.5

## 0.5.0

### Minor Changes

- add OpenAI/Groq STT - [#153](https://github.com/livekit/agents-js/pull/153) ([@nbsp](https://github.com/nbsp))

### Patch Changes

- add ChunkedStream, openai.TTS - [#155](https://github.com/livekit/agents-js/pull/155) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`95ac1798daf846a14a4fb8b240412a7f66a897e6`](https://github.com/livekit/agents-js/commit/95ac1798daf846a14a4fb8b240412a7f66a897e6), [`cb500cb4319aab982d965c2ff118d2acbac965a8`](https://github.com/livekit/agents-js/commit/cb500cb4319aab982d965c2ff118d2acbac965a8), [`ddab1203ac56a88aa44defcc46f60b761b006292`](https://github.com/livekit/agents-js/commit/ddab1203ac56a88aa44defcc46f60b761b006292), [`cb500cb4319aab982d965c2ff118d2acbac965a8`](https://github.com/livekit/agents-js/commit/cb500cb4319aab982d965c2ff118d2acbac965a8)]:
  - @livekit/agents@0.4.4

## 0.4.3

### Patch Changes

- Updated dependencies []:
  - @livekit/agents@0.4.3

## 0.4.2

### Patch Changes

- Updated dependencies [[`38dd4c7d820de6faad512f0ac57c60f0fb1963be`](https://github.com/livekit/agents-js/commit/38dd4c7d820de6faad512f0ac57c60f0fb1963be)]:
  - @livekit/agents@0.4.2

## 0.4.1

### Patch Changes

- Updated dependencies [[`d2f1ef9f54cd7dd13892aa2ebe2f3f348b01afcb`](https://github.com/livekit/agents-js/commit/d2f1ef9f54cd7dd13892aa2ebe2f3f348b01afcb)]:
  - @livekit/agents@0.4.1

## 0.4.0

### Minor Changes

- OpenAI function calling: support arrays and optional fields in function call schema - [#140](https://github.com/livekit/agents-js/pull/140) ([@nbsp](https://github.com/nbsp))

- add OpenAI LLM - [#140](https://github.com/livekit/agents-js/pull/140) ([@nbsp](https://github.com/nbsp))

### Patch Changes

- add ChatContext - [#140](https://github.com/livekit/agents-js/pull/140) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`d9273f27ae8df6c41e56a8258f540a4ffd9a7b7b`](https://github.com/livekit/agents-js/commit/d9273f27ae8df6c41e56a8258f540a4ffd9a7b7b), [`b4b9c1d337ff9a0212e90fb31002d4fcf58fe287`](https://github.com/livekit/agents-js/commit/b4b9c1d337ff9a0212e90fb31002d4fcf58fe287), [`4713a0490a3e4cd823aa648172c618ea924ae5d6`](https://github.com/livekit/agents-js/commit/4713a0490a3e4cd823aa648172c618ea924ae5d6), [`09782ec316590aa956d1a234dfb5594a8974dbfc`](https://github.com/livekit/agents-js/commit/09782ec316590aa956d1a234dfb5594a8974dbfc), [`d32f2470d4d1ea6786f4e13334f7251cc9823c04`](https://github.com/livekit/agents-js/commit/d32f2470d4d1ea6786f4e13334f7251cc9823c04), [`37bcf55aa75a289978af82e86332298dd7c07c73`](https://github.com/livekit/agents-js/commit/37bcf55aa75a289978af82e86332298dd7c07c73), [`35265a5b58adcbc048078d39c115412734dd4462`](https://github.com/livekit/agents-js/commit/35265a5b58adcbc048078d39c115412734dd4462), [`61899cde8c7fc19791d9d7d6a5ccabc2bb8f94dd`](https://github.com/livekit/agents-js/commit/61899cde8c7fc19791d9d7d6a5ccabc2bb8f94dd), [`644effb7c607e214e8d3ff8147afa7aec4a2496b`](https://github.com/livekit/agents-js/commit/644effb7c607e214e8d3ff8147afa7aec4a2496b), [`0e40262f3a60823d3d9cabbbd90f71c943db6c0e`](https://github.com/livekit/agents-js/commit/0e40262f3a60823d3d9cabbbd90f71c943db6c0e), [`cb788b7c37ca2297c04f5deb410a2fdab70d5c5f`](https://github.com/livekit/agents-js/commit/cb788b7c37ca2297c04f5deb410a2fdab70d5c5f), [`f844e8bb865beadbc58ea1c3a21e362aee1dce55`](https://github.com/livekit/agents-js/commit/f844e8bb865beadbc58ea1c3a21e362aee1dce55)]:
  - @livekit/agents@0.4.0

## 0.3.5

### Patch Changes

- fix(treewide): use newer rtc-node version - [#118](https://github.com/livekit/agents-js/pull/118) ([@nbsp](https://github.com/nbsp))

- Update everything to rtc 0.11.0 - [#125](https://github.com/livekit/agents-js/pull/125) ([@bcherry](https://github.com/bcherry))

- Updated dependencies [[`1697907941f6afbbfcc6385d56d0894abb8768cc`](https://github.com/livekit/agents-js/commit/1697907941f6afbbfcc6385d56d0894abb8768cc), [`99eb758e6b3e965cb842e4ba6ef95551978fd1e0`](https://github.com/livekit/agents-js/commit/99eb758e6b3e965cb842e4ba6ef95551978fd1e0), [`d8de7546566324cbb456613578c403c721481cb5`](https://github.com/livekit/agents-js/commit/d8de7546566324cbb456613578c403c721481cb5)]:
  - @livekit/agents@0.3.5

## 0.3.4

### Patch Changes

- Updated dependencies [[`2f158493ebb53df28d9941c2bd24d811cf62495a`](https://github.com/livekit/agents-js/commit/2f158493ebb53df28d9941c2bd24d811cf62495a), [`ed3d7595a8a0ab3fd1bfeb738c7d38889ceaf358`](https://github.com/livekit/agents-js/commit/ed3d7595a8a0ab3fd1bfeb738c7d38889ceaf358)]:
  - @livekit/agents@0.3.4

## 0.3.3

### Patch Changes

- Support for Azure OpenAI Realtime - [#110](https://github.com/livekit/agents-js/pull/110) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`062935a1677a4a6f6c99f7cd52dfebae41039a85`](https://github.com/livekit/agents-js/commit/062935a1677a4a6f6c99f7cd52dfebae41039a85), [`062935a1677a4a6f6c99f7cd52dfebae41039a85`](https://github.com/livekit/agents-js/commit/062935a1677a4a6f6c99f7cd52dfebae41039a85)]:
  - @livekit/agents@0.3.3

## 0.3.2

### Patch Changes

- A few more bugs and updates - [#88](https://github.com/livekit/agents-js/pull/88) ([@bcherry](https://github.com/bcherry))

- Updated dependencies [[`56333dd89486a1a10157f57576447d3bb7cb83c3`](https://github.com/livekit/agents-js/commit/56333dd89486a1a10157f57576447d3bb7cb83c3), [`07b4d4b123955bd850a208471d651810e075f0af`](https://github.com/livekit/agents-js/commit/07b4d4b123955bd850a208471d651810e075f0af)]:
  - @livekit/agents@0.3.2

## 0.3.1

### Patch Changes

- implement session close - [#79](https://github.com/livekit/agents-js/pull/79) ([@nbsp](https://github.com/nbsp))

- make sure rejects return errors, not string - [#84](https://github.com/livekit/agents-js/pull/84) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`d3db7cf19c696f611b5717ff8d510b2f910da712`](https://github.com/livekit/agents-js/commit/d3db7cf19c696f611b5717ff8d510b2f910da712), [`c0cce8a0f71cd8def7052917d8a6479e06178447`](https://github.com/livekit/agents-js/commit/c0cce8a0f71cd8def7052917d8a6479e06178447), [`e748aa4f7be76361c5fcafb03bdb760314b29a9f`](https://github.com/livekit/agents-js/commit/e748aa4f7be76361c5fcafb03bdb760314b29a9f), [`b35952ca243fecb087c898b670f5db0eaa1949bf`](https://github.com/livekit/agents-js/commit/b35952ca243fecb087c898b670f5db0eaa1949bf), [`4edacb8ba7dbbdd060dfedffe3116f1af4739b52`](https://github.com/livekit/agents-js/commit/4edacb8ba7dbbdd060dfedffe3116f1af4739b52)]:
  - @livekit/agents@0.3.1

## 0.3.0

### Minor Changes

- Hotfix for new API format - [#67](https://github.com/livekit/agents-js/pull/67) ([@bcherry](https://github.com/bcherry))

- Rename to MultimodalAgent, move to main package - [#74](https://github.com/livekit/agents-js/pull/74) ([@bcherry](https://github.com/bcherry))

- omniassistant overhaul - [#65](https://github.com/livekit/agents-js/pull/65) ([@nbsp](https://github.com/nbsp))

### Patch Changes

- update rtc-node to 0.9.0 - [#73](https://github.com/livekit/agents-js/pull/73) ([@nbsp](https://github.com/nbsp))

- Updated dependencies [[`9cb2313f06f9d013ca3b08980a7ade1b6b43a04a`](https://github.com/livekit/agents-js/commit/9cb2313f06f9d013ca3b08980a7ade1b6b43a04a), [`08b9a329c05a6a1369de7682f555445f669fea79`](https://github.com/livekit/agents-js/commit/08b9a329c05a6a1369de7682f555445f669fea79), [`d703265a57c4491d7799936117a8a2b8ad527653`](https://github.com/livekit/agents-js/commit/d703265a57c4491d7799936117a8a2b8ad527653), [`5cbd46c715ded05107cd78492d85551c2ce924ae`](https://github.com/livekit/agents-js/commit/5cbd46c715ded05107cd78492d85551c2ce924ae), [`eee688907aafdef8ca2856929b8eb10ba72e8dee`](https://github.com/livekit/agents-js/commit/eee688907aafdef8ca2856929b8eb10ba72e8dee), [`9cb2313f06f9d013ca3b08980a7ade1b6b43a04a`](https://github.com/livekit/agents-js/commit/9cb2313f06f9d013ca3b08980a7ade1b6b43a04a), [`856ebe2294962f64b81c8f635bd762b513b2faac`](https://github.com/livekit/agents-js/commit/856ebe2294962f64b81c8f635bd762b513b2faac), [`c509b62972892ea3945403ef0cd50c2ece3fd4f2`](https://github.com/livekit/agents-js/commit/c509b62972892ea3945403ef0cd50c2ece3fd4f2), [`45cb43f41a5d53a048eef392bb81313ad5e95121`](https://github.com/livekit/agents-js/commit/45cb43f41a5d53a048eef392bb81313ad5e95121), [`eb7e73173c46dbbcee4e728299b8fe05fb8fdc01`](https://github.com/livekit/agents-js/commit/eb7e73173c46dbbcee4e728299b8fe05fb8fdc01)]:
  - @livekit/agents@0.3.0

## 0.2.0

### Minor Changes

- mark omniassistant as alpha - [#59](https://github.com/livekit/agents-js/pull/59) ([@nbsp](https://github.com/nbsp))

### Patch Changes

- Fix assistant startup process - [#36](https://github.com/livekit/agents-js/pull/36) ([@bcherry](https://github.com/bcherry))

- Send agent transcript progressively and handle interruptions - [#40](https://github.com/livekit/agents-js/pull/40) ([@bcherry](https://github.com/bcherry))

- Add transcript support to realtime voice assistant - [`1063d2a25c4a01022948699e673d267d04c1ec05`](https://github.com/livekit/agents-js/commit/1063d2a25c4a01022948699e673d267d04c1ec05) ([@bcherry](https://github.com/bcherry))

- Updated dependencies [[`1c8caf04c148dfa57af4e844b6538d97d6be652a`](https://github.com/livekit/agents-js/commit/1c8caf04c148dfa57af4e844b6538d97d6be652a), [`5923b1a796642bec4892f41545ea1be1c6b9fb36`](https://github.com/livekit/agents-js/commit/5923b1a796642bec4892f41545ea1be1c6b9fb36), [`be7160d39ea57239a51fbf6ad2cbea1342cc1889`](https://github.com/livekit/agents-js/commit/be7160d39ea57239a51fbf6ad2cbea1342cc1889), [`24a4f58a23d4a3aad8620fcccabdab5d2e1152c7`](https://github.com/livekit/agents-js/commit/24a4f58a23d4a3aad8620fcccabdab5d2e1152c7), [`1063d2a25c4a01022948699e673d267d04c1ec05`](https://github.com/livekit/agents-js/commit/1063d2a25c4a01022948699e673d267d04c1ec05), [`36c553a60fef7621b9c4232b5c79555b2f83aad8`](https://github.com/livekit/agents-js/commit/36c553a60fef7621b9c4232b5c79555b2f83aad8)]:
  - @livekit/agents@0.2.0
