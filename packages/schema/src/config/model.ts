export * as ConfigModel from "./model.js"

import { Schema, SchemaGetter } from "effect"
import { Model } from "../model.js"
import { Provider } from "../provider.js"
import { optional } from "../schema.js"

const ProviderID = Provider.ID.check(Schema.isPattern(/^[^/#\s]+$/u))
const ModelID = Model.ID.check(Schema.isPattern(/^[^\s#/]+(?:\/[^\s#/]+)*$/u))
const VariantID = Model.VariantID.check(Schema.isPattern(/^[^\s#/]+(?:\/[^\s#/]+)*$/u))

const Explicit = Schema.Struct({
  providerID: ProviderID,
  model: ModelID,
  variant: VariantID.pipe(optional),
})

export const Short = Schema.String.check(
  Schema.isPattern(/^[^\s/#]+\/[^\s#/]+(?:\/[^\s#/]+)*(?:#[^\s#/]+(?:\/[^\s#/]+)*)?$/u),
).annotate({
  identifier: "Config.ModelShort",
})

export interface Selection extends Schema.Schema.Type<typeof Explicit> {}
export const Selection = Schema.Union([Short, Explicit])
  .pipe(
    Schema.decodeTo(Explicit, {
      decode: SchemaGetter.transform((input) => (typeof input === "string" ? parse(input) : input)),
      encode: SchemaGetter.passthrough({ strict: false }),
    }),
  )
  .annotate({ identifier: "Config.ModelSelection" })

function parse(input: string): Selection {
  const ref = Model.Ref.parse(input)
  return {
    providerID: ref.providerID,
    model: ref.id,
    ...(ref.variant ? { variant: ref.variant } : {}),
  }
}
