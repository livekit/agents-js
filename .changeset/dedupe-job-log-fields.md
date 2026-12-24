---
'@livekit/agents': patch
---

Stop emitting the job ID under three log field names. Job log records now carry each of `job_id`, `room_id`, `agent_name`, and `room_name` once, in snake_case; the duplicate `jobID` and `jobId` fields (and camelCase `roomName`) are gone.
