import { describe, expect, test } from "bun:test"
import { ConfigModelRoutes } from "@opencode/schema/config/model-routes"
import { expand } from "@opencode/core/config/plugin/model-routes"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Variant } from "@opencode/core/variant"

const variants = (door: string, packageName: string) =>
  Variant.resolve({
    ...Model.Info.default(Provider.ID.make(door), Model.ID.make("fixture-model")),
    package: packageName,
  }).map((item) => ({ id: item.id }))

const definitions = () => {
  const providerID = Provider.ID.make("openai")
  const models = new Map<string, Model.Info>([
    [
      "fixture-model",
      {
        ...Model.Info.default(providerID, Model.ID.make("fixture-model")),
        variants: variants("openai", "@opencode/ai/providers/openai"),
      },
    ],
  ])
  return new Map([[providerID, models]])
}

describe("D1 effort overlays", () => {
  test("an empty pool overlay inherits the medium member set and exact medium rung mapping", () => {
    const route = {
      levels: ["low", "medium", "high"],
      targets: [
        {
          model: { providerID: "openai", model: "fixture-model" },
          effort: { low: "low", medium: "medium", high: "xhigh" },
        },
      ],
      effort: { default: "medium", tiers: {} },
    } as unknown as ConfigModelRoutes.Route

    const expanded = expand("workhorse", new Map([["workhorse", route]]), definitions())

    expect(expanded.leaves).toHaveLength(1)
    expect(expanded.leaves[0]?.effort).toEqual({ low: "medium", medium: "medium", high: "medium" })
  })
})
