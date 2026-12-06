import { expect, test } from "bun:test"
import { Credential } from "@opencode/schema/credential"
import { Schema } from "effect"
import { CredentialGroup } from "../src/groups/credential.js"

test("provider quota response publishes credential attribution, never credential contents (oracle: HttpApi success schema)", () => {
  const response = [...CredentialGroup.endpoints["credential.providerQuota"].success][0]!
  const answer = {
    data: {
      providerId: "opendesign",
      providerName: "Open Design",
      credentialId: Credential.ID.make("cred_quota_fixture"),
      ok: true,
      configured: true,
      usage: null,
      fetchedAt: 1,
      cookie: "fixture-session-secret",
      key: "fixture-inference-secret",
    },
  }
  // SAFETY: HttpApi erases success schemas to Schema.Top; this response has no encoding services.
  const encoded = Schema.encodeSync(response as Schema.Codec<unknown>)(answer)
  expect(encoded).toMatchObject({ data: { credentialId: "cred_quota_fixture" } })
  expect(JSON.stringify(encoded)).not.toContain("fixture-session-secret")
  expect(JSON.stringify(encoded)).not.toContain("fixture-inference-secret")
})
