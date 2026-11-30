# A01: the Rust client tolerates leaner payloads that omit additive list fields

**TypeScript.** The core schemas require `ConfigUpdatedData.sections` and
`ProviderInfoWithModels.models`, but TS consumers guard with `Schema.is(UpdatedData)` rather than
requiring the fields, and recorded payloads (the F.7 parity fixture) carry `config.updated` with
`data: {}`. A leaner or older server that omits these fields is a normal input on the TS side.

**Rust.** The generated types decode the same leaner payloads: `sections` and `models` take
`#[serde(default)]` and decode as empty when absent (the generator's tolerated-omissions list in
`script/rust/types.ts`, opencode#2770). Identity and core routing fields (`id`, `name`,
`activation`, `package`, event ids and tags) stay required — a payload missing those is a decode
error, not a default.

**Reason.** The per-payload tolerance policy decided on opencode#2770 (2026-11-29): additive,
optional sections and model lists are tolerant; identity and routing stay strict; drift between
the generator and real payloads is surfaced by the conformance fixtures, not by runtime rejection.
