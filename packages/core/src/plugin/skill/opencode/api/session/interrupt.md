# session/interrupt

## POST /api/session/{sessionID}/interrupt

Interrupt active execution owned by this OpenCode process. Stops cascade background subagents; independent and detached children keep running. When force=true, stops everything under the session regardless of stop policy. Returns interrupted=true when an active execution was interrupted and false for the idle no-op. When resume=true, execution resumes pending steering input and next-in-line control items (manual compaction, moves) while queued prompts remain parked.

Parameters:
- `resume?: "true" | "false"` Set to true to resume pending steering input and next-in-line control items after interrupting.
- `force?: "true" | "false"`

Returns: `SessionInterruptResponse`

## Types

- `SessionInterruptResponse`: `{ interrupted: boolean }`
