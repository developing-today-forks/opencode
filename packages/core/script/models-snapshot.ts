import { gzipSync } from "node:zlib"
import type { BunPlugin } from "bun"
import { Effect, Schema } from "effect"
import { deadlineSignal, readBoundedResponseText } from "@opencode/util/http-body"
import { ModelsDev } from "../src/models-dev"

// A floor, not equality: guards against an error page or a truncated body
// that still parses as a small object.
const MINIMUM_PROVIDERS = 100
// Bounded by default (#1127): a stalled endpoint must not hang the refresh
// and an oversized body must not land in the committed snapshot. The real
// catalog is ~6 MB (235 providers, measured 2026-11-01); 32 MiB leaves >5x
// headroom while still refusing a hostile or broken response.
const FETCH_DEADLINE_MS = 30_000
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
export const committedSnapshot = new URL("../src/models-dev/snapshot.txt", import.meta.url)

export async function fetchModelsSnapshot() {
  const source = process.env.OPENCODE_MODELS_URL || "https://models.opencode.ai"
  const url = `${source}${ModelsDev.catalogPath}`
  const response = await fetch(url, { signal: deadlineSignal(undefined, FETCH_DEADLINE_MS) })
  if (!response.ok) throw new Error(`${url} returned ${response.status} ${response.statusText}`)
  const text = await readBoundedResponseText(
    response,
    MAX_RESPONSE_BYTES,
    () => new Error(`Catalog response from ${url} exceeded the ${MAX_RESPONSE_BYTES}-byte cap`),
  )
  return validateModelsSnapshot(trim(text))
}

// Model fields opencode never reads. Dropping them keeps the bundled copy small; every
// other field, including ones models.dev adds later, is kept as published.
const UNUSED_MODEL_FIELDS = new Set([
  "description",
  "canonical_id",
  "knowledge",
  "last_updated",
  "deprecation_date",
  "open_weights",
  "metadata",
])

const Catalog = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.StructWithRest(
      Schema.Struct({ models: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
)

function trim(text: string) {
  const catalog = Schema.decodeUnknownSync(Catalog)(text)
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(catalog).map(([id, provider]) => [
        id,
        {
          ...provider,
          models: Object.fromEntries(
            Object.entries(provider.models).map(([modelID, model]) => [
              modelID,
              Object.fromEntries(Object.entries(model).filter(([key]) => !UNUSED_MODEL_FIELDS.has(key))),
            ]),
          ),
        },
      ]),
    ),
  )
}

async function validateModelsSnapshot(text: string) {
  const providers = (await Effect.runPromise(ModelsDev.decodeSnapshot(text))).length
  if (providers < MINIMUM_PROVIDERS)
    throw new Error(`models.dev catalog has ${providers} providers, expected at least ${MINIMUM_PROVIDERS}`)
  return { text, providers }
}

async function compile(text: string) {
  const [base, withSpeeds] = await Promise.all([
    Effect.runPromise(ModelsDev.decodeSnapshotForCompile(text, false)),
    Effect.runPromise(ModelsDev.decodeSnapshotForCompile(text, true)),
  ])
  const baseByID = new Map(base.snapshots.map((snapshot) => [snapshot.info.id, JSON.stringify(snapshot)]))
  const speedDiff = withSpeeds.snapshots.filter((snapshot) => baseByID.get(snapshot.info.id) !== JSON.stringify(snapshot))
  const compiled: ModelsDev.CompiledSnapshot = {
    base: gzipSync(JSON.stringify(base.snapshots), { level: 9 }).toString("base64"),
    speeds: speedDiff.length > 0 ? gzipSync(JSON.stringify(speedDiff), { level: 9 }).toString("base64") : "",
    dateCosts: {
      base: base.dateCosts,
      speeds: withSpeeds.dateCosts,
    },
  }
  return { compiled, providers: base.snapshots.length }
}

export async function compileModelsSnapshot(text: string): Promise<ModelsDev.CompiledSnapshot> {
  return (await compile(text)).compiled
}

export function compiledModelsSnapshotModule(compiled: ModelsDev.CompiledSnapshot) {
  return `export const bundled = ${JSON.stringify(compiled)}\n`
}

export async function bundledModelsSnapshot() {
  const file = process.env.OPENCODE_MODELS_SNAPSHOT
  const { compiled, providers } = await compile(await Bun.file(file ?? committedSnapshot).text())
  if (file) {
    if (providers < MINIMUM_PROVIDERS)
      throw new Error(`models.dev catalog has ${providers} providers, expected at least ${MINIMUM_PROVIDERS}`)
    console.log(`bundling models.dev catalog from ${file} (${providers} providers)`)
  }
  return compiled
}

export function modelsSnapshotPlugin(compiled: ModelsDev.CompiledSnapshot): BunPlugin {
  const contents = compiledModelsSnapshotModule(compiled)
  return {
    name: "opencode-models-snapshot",
    setup(build) {
      build.onLoad({ filter: /models-dev[/\\]bundled\.[jt]s$/ }, () => ({ contents, loader: "js" }))
    },
  }
}
