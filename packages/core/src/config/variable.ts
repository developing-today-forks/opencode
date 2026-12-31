export * as ConfigVariable from "./variable.js"

import path from "path"
import { Effect } from "effect"
import { type ParseError, parse } from "jsonc-parser"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"

type ParseSource =
  | {
      type: "path"
      path: string
    }
  | {
      type: "virtual"
      source: string
      dir: string
    }

type SubstituteInput = ParseSource & {
  text: string
  env?: Record<string, string | undefined>
  /** Collects the resolved path of every {file:path} the text reads. */
  references?: Set<string>
}

/** Whether `index` sits inside a comment — a line comment or a block comment, on the
 * same line or spanning lines. String-aware: comment markers inside a quoted string
 * (a URL, say) are not comments, so a live reference after one still expands; a
 * reference inside comment text stays literal even when code precedes the comment.
 * Scans from the start of the text because a block comment covering `index` may have
 * opened on an earlier line. */
const commented = (text: string, index: number) => {
  let quoted = false
  let line = false
  let block = false
  for (let i = 0; i < index; i++) {
    const char = text[i]
    if (line) {
      if (char === "\n") line = false
      continue
    }
    if (block) {
      if (char === "*" && text[i + 1] === "/") {
        block = false
        i++
      }
      continue
    }
    if (quoted) {
      if (char === "\\") i++
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === "/" && text[i + 1] === "/") line = true
    else if (char === "/" && text[i + 1] === "*") {
      block = true
      i++
    }
  }
  return line || block
}

const envPattern = /\{env:([^}]+)\}/g

// Shell-style default: {env:VAR:-fallback} resolves to the fallback when VAR is unset or empty, so a config can name a
// working default instead of silently substituting "". Own-property resolution only: a plain lookup reads through the
// prototype chain, so {env:constructor} would inject the Object function source and ignore any fallback.
const envValue = (token: string, env: Record<string, string | undefined> | undefined) => {
  const separator = token.indexOf(":-")
  const name = separator === -1 ? token : token.slice(0, separator)
  const fallback = separator === -1 ? "" : token.slice(separator + 2)
  const supplied = env && Object.hasOwn(env, name) ? env[name] : undefined
  return (supplied ?? (Object.hasOwn(process.env, name) ? process.env[name] : undefined)) || fallback
}

// A reference inside a comment stays literal, so a commented-out example never expands, and a newline in the value
// cannot break out of the comment into live config text.
const replaceEnv = (text: string, env: Record<string, string | undefined> | undefined, escape: boolean) =>
  text.replace(envPattern, (match, token: string, index: number) => {
    if (commented(text, index)) return match
    const value = envValue(token, env)
    return escape ? JSON.stringify(value).slice(1, -1) : value
  })

/** Apply {env:VAR} and {env:VAR:-fallback} substitutions to JSON/JSONC config text, escaping only when raw values
 * break JSON. */
export function substituteEnv(text: string, env?: Record<string, string | undefined>): string {
  if (!text.includes("{env:")) return text
  const raw = replaceEnv(text, env, false)
  const errors: ParseError[] = []
  parse(raw, errors, { allowTrailingComma: true })
  if (!errors.length) return raw
  return replaceEnv(text, env, true)
}

/** Apply {env:VAR}, {env:VAR:-fallback} and {file:path} substitutions to config text. */
export const substitute = Effect.fn("ConfigVariable.substitute")(function* (input: SubstituteInput) {
  if (!input.text.includes("{file:")) return substituteEnv(input.text, input.env)
  // Build both env variants in one pass so substituted values cannot introduce new tokens.
  // Escape only when raw values break the JSON (e.g. Windows paths), so configs that parse today keep their meaning.
  const result = yield* substituteTokens(input)
  const errors: ParseError[] = []
  if (input.text.includes("{env:")) parse(result.raw, errors, { allowTrailingComma: true })
  if (!errors.length) return result.raw
  return result.escaped
})

const substituteTokens = Effect.fnUntraced(function* (input: SubstituteInput) {
  const fs = yield* FSUtil.Service
  const configDir = input.type === "path" ? path.dirname(input.path) : input.dir
  const configSource = input.type === "path" ? input.path : input.source
  let raw = ""
  let escaped = ""
  let cursor = 0

  for (const match of input.text.matchAll(/\{file:((?:\{env:[^}]+\}|[^}])+)\}|\{env:([^}]+)\}/g)) {
    const token = match[0]
    const index = match.index
    const preceding = input.text.slice(cursor, index)
    raw += preceding
    escaped += preceding

    // References are matched only in the config's own text, so a {file:...} that arrives inside an env value or
    // fallback stays literal and env contents cannot read local files into the config.
    if (commented(input.text, index)) {
      raw += token
      escaped += token
      cursor = index + token.length
      continue
    }

    if (match[2] !== undefined) {
      const value = envValue(match[2], input.env)
      raw += value
      escaped += JSON.stringify(value).slice(1, -1)
      cursor = index + token.length
      continue
    }

    // The path is not config text, so `//` in it is a separator rather than a comment.
    const filePath = match[1].replace(envPattern, (_, name: string) => envValue(name, input.env))
    const resolvedPath = path.resolve(configDir, FSUtil.expandHome(filePath, Global.Path.home))
    input.references?.add(resolvedPath)
    // Like a missing {env:VAR}, a missing or unreadable file substitutes empty so one stale secret
    // reference cannot take down every Location that loads this config.
    const fileContent = yield* fs.readFileString(resolvedPath).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("config file reference is missing or unreadable", {
          source: configSource,
          reference: token,
          path: resolvedPath,
          cause,
        }).pipe(Effect.as("")),
      ),
    )

    const content = JSON.stringify(fileContent.trim()).slice(1, -1)
    raw += content
    escaped += content
    cursor = index + token.length
  }

  const remaining = input.text.slice(cursor)
  return { raw: raw + remaining, escaped: escaped + remaining }
})
