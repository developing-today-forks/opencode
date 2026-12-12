import { DateTime, Option, Schema, SchemaGetter } from "effect"

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Epoch milliseconds representable as a JS Date: integers within ±8640000000000000. Finite values outside this range (e.g. 1e300) decode to an Invalid Date and must be rejected at the boundary. */
export const EpochMillis = Schema.Int.check(Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 }))

export const RelativePath = Schema.String.pipe(
  Schema.brand("RelativePath"),
  Schema.annotate({ identifier: "RelativePath" }),
)
export type RelativePath = typeof RelativePath.Type

export const AbsolutePath = Schema.String.pipe(
  Schema.brand("AbsolutePath"),
  Schema.annotate({ identifier: "AbsolutePath" }),
)
export type AbsolutePath = typeof AbsolutePath.Type

export const optional = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema).pipe(
    Schema.decodeTo(Schema.optional(Schema.toType(schema)), {
      decode: SchemaGetter.passthrough({ strict: false }),
      encode: SchemaGetter.transformOptional(Option.filter((value) => value !== undefined)),
    }),
  )

// Effect schemas expose `make` through prototype getters, so `Object.assign` cannot override it.
// Defining the properties replaces a constructor as long as the schema's own `make` has not been read.
export const withStatics = <S extends object, M extends Record<string, unknown>>(schema: S, methods: M): S & M =>
  Object.defineProperties(schema, Object.getOwnPropertyDescriptors(methods)) as S & M

export const statics =
  <S extends object, M extends Record<string, unknown>>(methods: (schema: S) => M) =>
  (schema: S): S & M =>
    withStatics(schema, methods(schema))

// The range check keeps an out-of-range finite value (e.g. a replayed reasoning part with
// time.created: 1e30) a schema issue instead of a defect: DateTime.makeUnsafe throws on it inside
// the plain transform below, and that throw escaped decode error handling (opencode#3123).
export const DateTimeUtcFromMillis = Schema.Finite.check(
  Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 }),
).pipe(
  Schema.decodeTo(Schema.DateTimeUtc, {
    decode: SchemaGetter.transform((value) => DateTime.makeUnsafe(value)),
    encode: SchemaGetter.transform((value) => DateTime.toEpochMillis(value)),
  }),
)
