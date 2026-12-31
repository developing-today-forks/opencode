import { EOL } from "node:os"
import { Effect } from "effect"
import type { IntegrationInfo } from "@opencode/client"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, loadIntegrations } from "./shared"
import { errorMessage } from "../../../util/error"

export default Runtime.handler(Commands.commands.auth.commands.list, (input) =>
  list(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)

const list = Effect.fn("cli.auth.list")(function* (input) {
  const client = yield* createClient()
  const integrations = (yield* loadIntegrations(client)).filter((integration) => integration.connections.length > 0)
  if (input.format === "json") {
    process.stdout.write(
      JSON.stringify(
        integrations.map((integration) => ({
          id: integration.id,
          name: integration.name,
          connections: integration.connections,
        })),
        null,
        2,
      ) + EOL,
    )
    return
  }
  process.stdout.write(formatConnections(integrations) + EOL)
})

/**
 * Backends each OpenAI credential method serves (#1119): naming the active method and its
 * backend in `auth list` makes a credential-method mismatch visible before a call fails.
 */
const openaiMethodBackends: Record<string, string> = {
  "chatgpt-token-sharing": "https://api.openai.com/v1",
  "chatgpt-browser": "https://chatgpt.com/backend-api/codex",
  "chatgpt-headless": "https://chatgpt.com/backend-api/codex",
}

function openaiMethodDetail(integrationID: string, methodID: string | undefined) {
  if (integrationID !== "openai" || !methodID) return undefined
  const backend = openaiMethodBackends[methodID]
  return backend ? `active method ${methodID} (${backend})` : `active method ${methodID}`
}

export function formatConnections(integrations: IntegrationInfo[]) {
  const rows = integrations.flatMap((integration) => {
    const credentials = integration.connections.filter((connection) => connection.type === "credential")
    // Connections are ordered active-first, matching auth switch's "(active)" convention.
    const activeID = credentials.length > 1 ? credentials[0]?.id : undefined
    return integration.connections.map((connection) => {
      const details = [
        ...(connection.type === "credential" && connection.id === activeID ? ["active"] : []),
        ...(connection.status?.status === "needs_auth"
          ? [connection.status.message ? `re-auth required: ${connection.status.message}` : "re-auth required"]
          : []),
      ]
      const base = connection.type === "credential" ? "stored" : "environment"
      const method =
        connection.type === "credential" && connection === credentials[0]
          ? openaiMethodDetail(integration.id, connection.methodID)
          : undefined
      return {
        integration: integration.name,
        source: connection.type === "credential" ? connection.label : connection.name,
        type: (details.length > 0 ? `${base} (${details.join(", ")})` : base) + (method ? ` ${method}` : ""),
      }
    })
  })
  if (rows.length === 0) return "No authenticated integrations"
  const width = Math.max(...rows.map((row) => row.integration.length)) + 2
  const sourceWidth = Math.max(28, ...rows.map((row) => row.source.length + 2))
  return rows.map((row) => row.integration.padEnd(width) + row.source.padEnd(sourceWidth) + row.type).join(EOL)
}
