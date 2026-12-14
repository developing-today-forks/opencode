import { expect, test } from "bun:test"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { RouteAdjustTool } from "@opencode/core/tool/plugin/route-adjust"
import { RouteStatsTool } from "@opencode/core/tool/plugin/route-stats"
import { RouteUsageTool } from "@opencode/core/tool/plugin/route-usage"
import { Permission } from "@opencode/core/permission"

// Oracle: route administration stays registered and executable on demand, but
// never pins its complete schema into every session's native tool prefix.
test("route administration is unpinned Code Mode with unchanged schemas and executors", () => {
  const registered: unknown[] = []
  const editor = { add: (tool: unknown) => registered.push(tool) } as unknown as ToolEditor
  const permission = {} as Permission.Interface
  RouteAdjustTool.add(editor, permission)
  RouteStatsTool.add(editor, permission)
  RouteUsageTool.add(editor)
  expect(registered).toHaveLength(3)
  for (const [index, source] of [RouteAdjustTool, RouteStatsTool, RouteUsageTool].entries()) {
    expect(registered[index]).toMatchObject({ name: source.name, options: { codemode: { pinned: false } },
      description: source.description, input: source.Input, output: source.Output, execute: expect.any(Function) })
  }
})
