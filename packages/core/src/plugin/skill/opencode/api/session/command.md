# session/command

## POST /api/session/{sessionID}/command

Durably admit one slash command and return on admission: an unknown command still fails the request, a known one executes in admission order, and its start, completion and failure arrive as session events and inbox records.

Body:
- `id?: string`
- `name: string`
- `text: string` The command's arguments.
- `files?: PromptInput.FileAttachment[]`
- `agents?: Prompt.AgentAttachment[]`
- `skills?: PromptInput.SkillAttachment[]`
- `delivery?: "steer" | "queue"` steer delivers before the agent's next model call, even mid-work. queue waits until the agent finishes its current work, then delivers one queued item at a time. Sending defaults to steer.

Returns: `{ data: Session.Inbox.Command }`

## Types

- `Prompt.AgentAttachment`: `{ name: string; mention?: Prompt.Mention }` An agent @-mentioned in the prompt, such as @explore, to suggest the model use it. Only the @name in text reaches the model; this records which agent it names and doesn't change the session's own agent.
- `Prompt.FileSource`: `{ type: "inline" } | { type: "uri"; uri: string }`
- `Prompt.Mention`: `{ start: number; end: number; text: string }`
- `PromptInput.FileAttachment`: `{ uri: string; source?: Prompt.FileSource; name?: string; description?: string; mention?: Prompt.Mention }`
- `PromptInput.SkillAttachment`: `{ id: string; mention?: Prompt.Mention }`
- `Session.Inbox.Command`: `{ id: string; sessionID: string; time: { created }; type: "command"; payload: Session.Inbox.CommandPayload; delivery: "steer" | "queue" }`
- `Session.Inbox.CommandPayload`: `{ command: string; text: string; files?: PromptInput.FileAttachment[]; agents?: Prompt.AgentAttachment[]; skills?: PromptInput.SkillAttachment[] }`
