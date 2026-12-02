import { expect, test } from "bun:test"

// Oracle: Bun's TypeScript parser, the same parser used by the CLI bundle. A missing brace in isAsk once made
// the EOF self-export appear inside a function; the Nix build then failed with the misleading "Unexpected export".
test("the ACP turn module parses as a complete module", async () => {
  const source = await Bun.file(new URL("../../src/acp/turn.ts", import.meta.url)).text()
  expect(() => new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source)).not.toThrow()
})
