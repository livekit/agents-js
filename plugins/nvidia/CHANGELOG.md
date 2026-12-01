# @livekit/agents-plugin-nvidia

## 1.12.0

### Patch Changes

- Replay buffered input when a streaming TTS attempt fails before audio. Release the buffer once the stream emits audio. Keep provider-owned retries for streams that manage their own input. - [#2578](https://github.com/livekit/agents-js/pull/2578) ([@bogdanovich](https://github.com/bogdanovich))

  ElevenLabs stops sending to interrupted or failed contexts. Sarvam keeps a failed socket from ending the stream before retry. Resemble honors the configured retry budget for pre-audio connection failures.

- Updated dependencies [[`fe1cc4d`](https://github.com/livekit/agents-js/commit/fe1cc4d56b4ebdf0d5edf49e7ceab29413938255), [`b6be090`](https://github.com/livekit/agents-js/commit/b6be090d36b754954845c11cf4e5da845a618f5c), [`4346fd1`](https://github.com/livekit/agents-js/commit/4346fd1b3c14cc5a76e77a62744d80b421b008b3), [`479b83e`](https://github.com/livekit/agents-js/commit/479b83ed0ffa1ab144184f26a47494f4fcfdfb2e), [`8daf9d1`](https://github.com/livekit/agents-js/commit/8daf9d160150c877af3bc5fd8fd8f57ff7bc76f1), [`de50051`](https://github.com/livekit/agents-js/commit/de500510ec836fd081da2fc48e5d97c8b42cdf29), [`b6698de`](https://github.com/livekit/agents-js/commit/b6698de37bb1dcdf00d5635acf1067de693e7551), [`c646f9f`](https://github.com/livekit/agents-js/commit/c646f9f6803120280ac3fec2e12c2cf7a6ef82f3), [`d510466`](https://github.com/livekit/agents-js/commit/d510466c341398903e1dc5a34433b8cf0996b9e6), [`b6be090`](https://github.com/livekit/agents-js/commit/b6be090d36b754954845c11cf4e5da845a618f5c)]:
  - @livekit/agents@1.12.0

## 1.11.0

### Patch Changes

- Updated dependencies [[`462e54b`](https://github.com/livekit/agents-js/commit/462e54b7fc7d5f65e1c39c49f4be61aab003cd3c), [`5fa40c3`](https://github.com/livekit/agents-js/commit/5fa40c3e108ea47487678be8e281183dbd6d0da2), [`54cd068`](https://github.com/livekit/agents-js/commit/54cd068645b4bfb1729dfdbafd55ec36cf4e379e), [`9155a34`](https://github.com/livekit/agents-js/commit/9155a349ce01957374f12758199c4dd54a332df0), [`669d7d1`](https://github.com/livekit/agents-js/commit/669d7d1fcd567e7067b514eab1f0dbecb82b1b16), [`b86ba76`](https://github.com/livekit/agents-js/commit/b86ba76fed1726916c6cee81034c9505366a10e4), [`f170f63`](https://github.com/livekit/agents-js/commit/f170f632142cf71d7e17b99cefff9cac3135ffc7), [`0e78274`](https://github.com/livekit/agents-js/commit/0e78274971de67377615852d6db5831b18fd549a), [`556fcc1`](https://github.com/livekit/agents-js/commit/556fcc1ee285164557a459ca4b0ef7780a88118e), [`e9e8bd7`](https://github.com/livekit/agents-js/commit/e9e8bd72b8a5f54c2dd4e09851afaf63235232b6), [`3b80d1b`](https://github.com/livekit/agents-js/commit/3b80d1b37c5b0ed386ecdebfc150ff4ae4df76e1)]:
  - @livekit/agents@1.11.0

## 1.10.1

### Patch Changes

- Updated dependencies [[`393a962`](https://github.com/livekit/agents-js/commit/393a9622d30dfa292237929383cb85291ab237df), [`3629c58`](https://github.com/livekit/agents-js/commit/3629c58eaaac5231c456ed8e5654abc2669b7ac7), [`5045892`](https://github.com/livekit/agents-js/commit/5045892ba334769f2639966353939f9916251844), [`6efe6e3`](https://github.com/livekit/agents-js/commit/6efe6e31f69e88ec1fe5ed8acfbbf33d7ea4dbbc), [`5dcb15f`](https://github.com/livekit/agents-js/commit/5dcb15f3d52abdaabf7cc0d1b1df5e604cf266a8), [`ba51ee9`](https://github.com/livekit/agents-js/commit/ba51ee9e220a14fa9e333062b5a1c7e180410670), [`469c317`](https://github.com/livekit/agents-js/commit/469c317645b971fc53178fe06b68195847d94d2a), [`03a8821`](https://github.com/livekit/agents-js/commit/03a88211113dbec0f431d9cd5148115e942396f1)]:
  - @livekit/agents@1.10.1

## 1.10.0

### Patch Changes

- Add NVIDIA Riva STT and TTS support, including word timestamps and speaker diarization. - [#2911](https://github.com/livekit/agents-js/pull/2911) ([@rosetta-livekit-bot](https://github.com/apps/rosetta-livekit-bot))

- Updated dependencies [[`71669d7`](https://github.com/livekit/agents-js/commit/71669d7ea707693fb27162f4f079ef1e6dee7c9f), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`6a792a8`](https://github.com/livekit/agents-js/commit/6a792a855154610fee263de336c0a890e25f7332), [`bd78ca6`](https://github.com/livekit/agents-js/commit/bd78ca6f2883367fcfd838022feb7c3a56115bd5), [`649a0fd`](https://github.com/livekit/agents-js/commit/649a0fd06a02f22f2d1e78c7f8f2245edd029466), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`4e09f9f`](https://github.com/livekit/agents-js/commit/4e09f9f30e1ad728f3430340769345c140f4f08f), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`e70edf1`](https://github.com/livekit/agents-js/commit/e70edf17ff5d71d5796be0e221a1b078258559a0), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`87f16a7`](https://github.com/livekit/agents-js/commit/87f16a77480677399696d613156e757f81555299), [`a732639`](https://github.com/livekit/agents-js/commit/a73263981680aed952276a6bafd08326900379f8), [`c83eadf`](https://github.com/livekit/agents-js/commit/c83eadfe9010ff5096ac5908ecbb79bf4a6eb0c6), [`acef7b9`](https://github.com/livekit/agents-js/commit/acef7b9820b770c3f29b86007136e11b66c95f45), [`6769e16`](https://github.com/livekit/agents-js/commit/6769e1602b176e0d922984dd6fa304ff06e46a5e), [`6300203`](https://github.com/livekit/agents-js/commit/63002038388d3dbd91a788b215df9abe34b7f502), [`89a5cde`](https://github.com/livekit/agents-js/commit/89a5cdeacd28304ca3b673da77533469ac571d2c), [`b78ac16`](https://github.com/livekit/agents-js/commit/b78ac16200690ab6cfc8f8f9c4bc0c29138c36d8), [`33ad19e`](https://github.com/livekit/agents-js/commit/33ad19ec3fdc384c73b701b69391520aee0fb0b7), [`1178dff`](https://github.com/livekit/agents-js/commit/1178dffb099782ed37a419e73bfcaca180ef10fa), [`5f0e9fc`](https://github.com/livekit/agents-js/commit/5f0e9fc58f7224a24f8caa2970040cc74bf1d47d), [`a423bf3`](https://github.com/livekit/agents-js/commit/a423bf3f8f46e41c2abac18e22f9644bf77db2d2)]:
  - @livekit/agents@1.10.0
