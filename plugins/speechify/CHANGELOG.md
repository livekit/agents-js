# @livekit/agents-plugin-speechify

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

- Updated dependencies [[`71669d7`](https://github.com/livekit/agents-js/commit/71669d7ea707693fb27162f4f079ef1e6dee7c9f), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`6a792a8`](https://github.com/livekit/agents-js/commit/6a792a855154610fee263de336c0a890e25f7332), [`bd78ca6`](https://github.com/livekit/agents-js/commit/bd78ca6f2883367fcfd838022feb7c3a56115bd5), [`649a0fd`](https://github.com/livekit/agents-js/commit/649a0fd06a02f22f2d1e78c7f8f2245edd029466), [`ab62370`](https://github.com/livekit/agents-js/commit/ab62370ded97fe29084c46bc710a188156293409), [`4e09f9f`](https://github.com/livekit/agents-js/commit/4e09f9f30e1ad728f3430340769345c140f4f08f), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`e70edf1`](https://github.com/livekit/agents-js/commit/e70edf17ff5d71d5796be0e221a1b078258559a0), [`95edcd7`](https://github.com/livekit/agents-js/commit/95edcd7dc75efaaf3ec6d7ac59894e0db9cf5da1), [`87f16a7`](https://github.com/livekit/agents-js/commit/87f16a77480677399696d613156e757f81555299), [`a732639`](https://github.com/livekit/agents-js/commit/a73263981680aed952276a6bafd08326900379f8), [`c83eadf`](https://github.com/livekit/agents-js/commit/c83eadfe9010ff5096ac5908ecbb79bf4a6eb0c6), [`acef7b9`](https://github.com/livekit/agents-js/commit/acef7b9820b770c3f29b86007136e11b66c95f45), [`6769e16`](https://github.com/livekit/agents-js/commit/6769e1602b176e0d922984dd6fa304ff06e46a5e), [`6300203`](https://github.com/livekit/agents-js/commit/63002038388d3dbd91a788b215df9abe34b7f502), [`89a5cde`](https://github.com/livekit/agents-js/commit/89a5cdeacd28304ca3b673da77533469ac571d2c), [`b78ac16`](https://github.com/livekit/agents-js/commit/b78ac16200690ab6cfc8f8f9c4bc0c29138c36d8), [`33ad19e`](https://github.com/livekit/agents-js/commit/33ad19ec3fdc384c73b701b69391520aee0fb0b7), [`1178dff`](https://github.com/livekit/agents-js/commit/1178dffb099782ed37a419e73bfcaca180ef10fa), [`5f0e9fc`](https://github.com/livekit/agents-js/commit/5f0e9fc58f7224a24f8caa2970040cc74bf1d47d), [`a423bf3`](https://github.com/livekit/agents-js/commit/a423bf3f8f46e41c2abac18e22f9644bf77db2d2)]:
  - @livekit/agents@1.10.0

## 1.9.5

### Patch Changes

- Updated dependencies [[`9ef420f`](https://github.com/livekit/agents-js/commit/9ef420f11bfd486c9c0ac65266924f55b2965e4b), [`f03a68e`](https://github.com/livekit/agents-js/commit/f03a68ef2bcfede42163b1d76aa7c31dc9496eca), [`3abfd22`](https://github.com/livekit/agents-js/commit/3abfd22045a83ca407f6784be1fc5059c6810bf9), [`a2c220f`](https://github.com/livekit/agents-js/commit/a2c220fc910d1080904774c16d12f8e6df9ef240), [`e3c31ff`](https://github.com/livekit/agents-js/commit/e3c31ff5fb7599b753c69e01e4db860ae15ec254), [`d3dd8c1`](https://github.com/livekit/agents-js/commit/d3dd8c119a26af6ef6b227b527273a48950437e0), [`3d35950`](https://github.com/livekit/agents-js/commit/3d35950a173a1d30276c80f3cb131796f52febd5), [`41a4f94`](https://github.com/livekit/agents-js/commit/41a4f94ebb43bffc064ed415d11e7cdba1be062f)]:
  - @livekit/agents@1.9.5

## 1.9.4

### Patch Changes

- Updated dependencies [[`f6a9c65`](https://github.com/livekit/agents-js/commit/f6a9c65072d47455b71a6e82e364aee904902c97), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`0b9cab4`](https://github.com/livekit/agents-js/commit/0b9cab4f0eb7c68088d7ff329edcbd94b1b86dd8), [`b146170`](https://github.com/livekit/agents-js/commit/b14617071c691a15cd77421efd1f263c287503a2), [`fdfb565`](https://github.com/livekit/agents-js/commit/fdfb56537356c8924fbee5d32916a270e122e3c8), [`b05dc11`](https://github.com/livekit/agents-js/commit/b05dc11a72cfac080aae8f197105fbb7e3897351), [`1098fd8`](https://github.com/livekit/agents-js/commit/1098fd8ee2a8e4b0aec6ed02863ff1c42b94b105), [`67e3dd5`](https://github.com/livekit/agents-js/commit/67e3dd5bf8f4ce96ff88da1e2161ddb722be0fe3), [`d2e7d6b`](https://github.com/livekit/agents-js/commit/d2e7d6bbc05f0f70590809b36850f4b9bf4114a8), [`6b81019`](https://github.com/livekit/agents-js/commit/6b81019447f7fd9e96227054ae1157de137858b2), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`9af6d53`](https://github.com/livekit/agents-js/commit/9af6d535f1ff7d3d49ad888ed660eb7ed3b54839), [`2e80241`](https://github.com/livekit/agents-js/commit/2e80241ffd57df30cf877f4497022a842e4f5332), [`767c7cb`](https://github.com/livekit/agents-js/commit/767c7cba771b7adc468bf8b59726c4b46086ff81), [`a686b06`](https://github.com/livekit/agents-js/commit/a686b066e18f4aed6e642743a8af36290b141039), [`095649c`](https://github.com/livekit/agents-js/commit/095649cbd2c30182080b5f6986835b779b39f3c2), [`e3babc6`](https://github.com/livekit/agents-js/commit/e3babc6c41096521931020ad5435b703d19c86c7), [`4b607c8`](https://github.com/livekit/agents-js/commit/4b607c8e2aa9f1f480b8f3a769ef1cafe8af0940), [`4705ed8`](https://github.com/livekit/agents-js/commit/4705ed8f34351e20f787f78225c50b0da77d6a02), [`df96ee8`](https://github.com/livekit/agents-js/commit/df96ee878e5fdc84071440edbc99aa07de4398ab), [`dae2ef2`](https://github.com/livekit/agents-js/commit/dae2ef22c677e250191f1086b6685af90a7725ee), [`96cc921`](https://github.com/livekit/agents-js/commit/96cc921efc57d05c25db68934e418b5fc38eb40c)]:
  - @livekit/agents@1.9.4

## 1.9.3

### Patch Changes

- Updated dependencies [[`6f29065`](https://github.com/livekit/agents-js/commit/6f290656d1c8008fd56d2cdfce5307d8830c771c), [`86b27fd`](https://github.com/livekit/agents-js/commit/86b27fd5a586fcfe15b431e79a59d2322b63dd13), [`5c63848`](https://github.com/livekit/agents-js/commit/5c6384841f46790cae78052d782fbcb08d8d1707), [`a98e389`](https://github.com/livekit/agents-js/commit/a98e389923422b7a4cba24eb16fdd6791c0c6cc6), [`21d2456`](https://github.com/livekit/agents-js/commit/21d245648d7c73ab3af7c4635024a2247de87d35), [`0cd613a`](https://github.com/livekit/agents-js/commit/0cd613ab064d3e3e6296059000cfc6975c5ab7f4), [`540837b`](https://github.com/livekit/agents-js/commit/540837b7e1194c09aeaef53fc95b9e224add2b75), [`edc9275`](https://github.com/livekit/agents-js/commit/edc92751fabe84f68307d0582bedf3f7b3e7e122), [`dcd8879`](https://github.com/livekit/agents-js/commit/dcd88795f714325cd01e0b7dc61252fd35827e54), [`bae7759`](https://github.com/livekit/agents-js/commit/bae775993e1517918cdf8b04bdbc068bee1ee578), [`c433a25`](https://github.com/livekit/agents-js/commit/c433a259309ea5e3d6004ae461e41cba43145b37), [`212a7b0`](https://github.com/livekit/agents-js/commit/212a7b0aa838d55d2f6adb75dbd4f14d02598bf5), [`3de8f13`](https://github.com/livekit/agents-js/commit/3de8f13b9ce2638261a2400846cff738f575e787), [`8ba33de`](https://github.com/livekit/agents-js/commit/8ba33deddeaa586f89a0f943fb1593fd925f6024), [`9ebffb7`](https://github.com/livekit/agents-js/commit/9ebffb79fc7d4c1092951d243a990c45352408fc), [`b6928f1`](https://github.com/livekit/agents-js/commit/b6928f158518d7db23bbe1647af426ab0eaf65e0)]:
  - @livekit/agents@1.9.3

## 1.9.2

### Patch Changes

- Add a Speechify TTS plugin that streams audio and word timestamps per sentence. - [#2611](https://github.com/livekit/agents-js/pull/2611) ([@vitalragaz](https://github.com/vitalragaz))

- Updated dependencies [[`6983459`](https://github.com/livekit/agents-js/commit/6983459517ccd4434c319375f3e2897d76d82e91), [`df97b86`](https://github.com/livekit/agents-js/commit/df97b867b3b16efbd348584c818cefc5536ef21a), [`361df82`](https://github.com/livekit/agents-js/commit/361df823ccc8bb00cafe682cfb46dcd7daf948ae), [`52e3a04`](https://github.com/livekit/agents-js/commit/52e3a04a12397e34cdd17f93b4cdece648769540), [`efd0f85`](https://github.com/livekit/agents-js/commit/efd0f851e0a13f52ee5ae8b7e617abc48ddc19b9), [`2c4d8c7`](https://github.com/livekit/agents-js/commit/2c4d8c7c3b8843a10086a0c351e79d641fe88eff), [`a3cd25b`](https://github.com/livekit/agents-js/commit/a3cd25bea26bf582796ada893fad8b47aaed6c89), [`f2d9487`](https://github.com/livekit/agents-js/commit/f2d9487b9c032b0183492f821644ea936a5385fb), [`7ca0d8c`](https://github.com/livekit/agents-js/commit/7ca0d8c5405a7b4d89cdb285dc87c882dd5292bf), [`ce9e830`](https://github.com/livekit/agents-js/commit/ce9e830305bf07b571c2c6f12884e0ab7100b52d), [`11e204f`](https://github.com/livekit/agents-js/commit/11e204f0eea5e5f057c1b10af27424c9b0cd87b8), [`573a31e`](https://github.com/livekit/agents-js/commit/573a31eed7389eada05c72a855a1da678333d215), [`7ca0d8c`](https://github.com/livekit/agents-js/commit/7ca0d8c5405a7b4d89cdb285dc87c882dd5292bf), [`0022fce`](https://github.com/livekit/agents-js/commit/0022fce99b7f879a8c14b5a2b6aaa7400df215c5)]:
  - @livekit/agents@1.9.2
