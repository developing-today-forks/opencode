export * as SessionSystemPrompt from "./system-prompt.js"

import PROMPT from "./runner/prompt/system.txt"
import DELEGATION_PROMPT from "./runner/prompt/delegation.txt"

const modelSwitchLine = DELEGATION_PROMPT.split("\n").find((line) => line.includes("`opencode.session_switch_model`"))

/** One shared capability line, including templates without delegation and append-mode prompts. */
export function withModelSwitchGuidance(prompt: string) {
  if (!modelSwitchLine) throw new Error("Shared delegation must include self-model switch guidance")
  const lines = prompt.split("\n")
  const first = lines.indexOf(modelSwitchLine)
  return first < 0
    ? `${prompt.trimEnd()}\n\n${modelSwitchLine}`
    : lines.filter((line, index) => line !== modelSwitchLine || index === first).join("\n")
}

/** Offered only with the repo_search tool, in every prompt family and custom agent prompt. */
export const REPO_SEARCH_GUIDANCE =
  "- Use repo_search to find docs or code by meaning or keywords when you do not know exact names; it ranks file and line snippets across a whole directory and reports how complete its index is. Use grep for exact text and glob for file names, and confirm what repo_search finds with read or grep before relying on it."

export function make(tools: string[]) {
  return render(PROMPT, tools)
}

export function render(prompt: string, tools: string[]) {
  const instructions: string[] = []
  if (tools.includes("shell")) {
    instructions.push(
      "- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.",
      "- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
    )
  }
  if (tools.includes("write")) {
    instructions.push(
      "- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.",
    )
  }
  if (tools.includes("edit")) {
    instructions.push(
      "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.",
    )
  }
  if (tools.includes("repo_search")) instructions.push(REPO_SEARCH_GUIDANCE)
  return withModelSwitchGuidance(
    prompt
      .replace("${OPENCODE_DELEGATION_GUIDANCE}", DELEGATION_PROMPT.trim())
      .replace("${OPENCODE_TOOL_GUIDANCE}", instructions.join("\n")),
  )
}

/**
 * Adds tool guidance a final system prompt lacks: prompt families without the tool guidance placeholder and
 * custom agent prompts (such as Explore's) never pass through `render`. Unchanged when the tool is not offered.
 */
export function withToolGuidance(prompt: string, tools: readonly string[]) {
  if (!tools.includes("repo_search") || prompt.includes(REPO_SEARCH_GUIDANCE)) return prompt
  return `${prompt}\n\n${REPO_SEARCH_GUIDANCE}`
}
