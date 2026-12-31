# Changelog

## 1.12.2

### Patch Changes

- Updated dependencies: @livekit/agents@1.12.2

## 1.12.1

### Patch Changes

- Updated dependencies: @livekit/agents@1.12.1

## 1.12.0

### Patch Changes

- Add the TypeSafe Jev decision model plugin with direct TypeSafe and OpenRouter support. Jev honors provider retry hints, including on direct TypeSafe 499 responses. The decision fallback adapter skips a model until its retry hint expires. - [#2857](https://github.com/livekit/agents-js/pull/2857) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Add Zoom and Perplexity decision models. All built-in decision models forward per-call headers through retries and fallback. - [#3177](https://github.com/livekit/agents-js/pull/3177) ([@rosetta-livekit-bot[bot]](https://github.com/rosetta-livekit-bot[bot]))
- Updated dependencies: @livekit/agents@1.12.0
