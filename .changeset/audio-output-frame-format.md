---
'@livekit/agents': patch
---

Play agent audio whose format changes or does not match the room output. A sample rate change in the middle of a reply no longer changes the playback speed, and frames with a different channel count are converted instead of failing with `sample_rate and num_channels don't match`.
