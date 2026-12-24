import { expect, test } from "bun:test"
import { ModalModels } from "@opencode/core/modal/models"
import { Model } from "@opencode/core/model"

test("Modal keeps missing per-token prices distinct from explicit zero prices", () => {
  const models = ModalModels.derive(
    "https://example.test/v1",
    [
      { id: "unpriced" },
      { id: "partial", pricing: { prompt: 0 } },
      { id: "free", pricing: { prompt: 0, completion: "0" } },
    ],
    [],
  )
  expect(models.get(Model.ID.make("unpriced"))?.cost).toEqual([])
  expect(models.get(Model.ID.make("partial"))?.cost).toEqual([])
  expect(models.get(Model.ID.make("free"))?.cost).toMatchObject([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])
})
