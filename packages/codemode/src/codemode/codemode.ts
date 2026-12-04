import { Effect, Schema } from "effect"
import { diagnostic } from "./diagnostic.js"
import type { Extension } from "./extension.js"
import { scanProgram, scanTools } from "./scan.js"
import { type Services, type ToolDescription, ToolRuntime } from "./tool-runtime.js"
import type { Tools } from "./tools.js"
import {
  formatLocation,
  fromBytes,
  globalNames,
  Host,
  type Run,
  // Code Mode exports its own Runtime type.
  Runtime as Language,
  type Snapshot,
  SnapshotError,
  type SnapshotHeader,
  toBytes,
} from "psychoscript/effect"

export const SuspendError: typeof Language.SuspendError = Language.SuspendError
export type SuspendError = Language.SuspendError
export { formatLocation, fromBytes, scanProgram, scanTools, SnapshotError, toBytes }
export type { Snapshot, SnapshotHeader }

/** A program parsed and compiled by `compile`, which `execute` and `program` run as they would its source. */
export type Script = Language.Script

const compiler = Language.make()

/** Compiles a program without running it, or gives the `Diagnostic` a run of it would fail with first. */
export const compile = (
  code: string,
): { readonly ok: true; readonly value: Script } | { readonly ok: false; readonly error: Diagnostic } => {
  const compiled = compiler.compile(code)
  return compiled.ok ? compiled : { ok: false, error: diagnostic(compiled.error) }
}

/** A tool call admitted during an execution. */
export type {
  CallResult,
  ExtensionInvocation,
  Hooks,
  ToolCall,
  ToolDescription,
  ToolInvocation,
} from "./tool-runtime.js"
/** Signature-construction helpers for host-owned catalog instructions. */
export { searchSignature, toolExpression } from "./tool-runtime.js"

/** Resource budgets enforced independently during each CodeMode program execution. */
export type ExecutionLimits = {
  /**
   * Wall-clock milliseconds before interruption. Result delivery waits for tool cleanup.
   * No default: absent means no timeout.
   */
  readonly timeoutMs?: number
  /** Maximum number of tool calls admitted by the runtime. No default: absent means unlimited. */
  readonly maxToolCalls?: number
  /**
   * Maximum UTF-8 bytes retained from the result and logs. Warnings have a separate equal budget;
   * truncation notices and host formatting are additional.
   */
  readonly maxOutputBytes?: number
}

export type ResolvedExecutionLimits = {
  readonly timeoutMs: number | undefined
  readonly maxToolCalls: number | undefined
  readonly maxOutputBytes: number | undefined
}

/** Options for one run of a runtime's program: `Runtime.execute`, `Runtime.program`, and `Runtime.resume`. */
export type RunOptions = {
  /**
   * Which of the runtime's extensions this run gets as globals; all of them by default. Each must be one the runtime
   * was made with, so its services are already part of the runtime's environment. A resumed run needs the ones it
   * started with.
   */
  readonly extensions?: ReadonlyArray<Extension>
}

/** Options for `Runtime.program`. */
export type ProgramOptions = RunOptions & {
  /** Names this run's host calls (`<runId>:<callId>`); a random UUID by default. */
  readonly runId?: string
}

/** How `program.suspend` saves a run's state. */
export type SuspendOptions = {
  /** The most bytes a saved state may take; a larger one fails the suspend, and the run goes on. */
  readonly maxBytes?: number
}

/** A named, versioned program-source library evaluated inside the interpreter. */
export type Library = {
  /** Global the library is bound to; must be a valid identifier and not shadow a built-in. */
  readonly name: string
  /** Library version, printed in instructions; additive-only within a major version. */
  readonly version: string
  /** JavaScript in the interpreter's supported subset; its top-level `return` is the library namespace. */
  readonly source: string
}

/** Configuration shared by `CodeMode.make` and `CodeMode.execute`. */
export type Options<Provided extends Record<string, unknown> = {}, Extensions extends ReadonlyArray<Extension> = []> = {
  /** Explicit tools exposed to the program as `tools`. */
  tools?: Provided & Tools<Services<Provided>>
  /** Hooks around every tool and extension call the program makes; see `Hooks`. */
  hooks?: ToolRuntime.Hooks<Environment<Provided, Extensions>>
  /** Host functions and values exposed as globals, also importable by Node module name; see `Extension.make`. */
  extensions?: Extensions
  /** Program-source libraries evaluated before the program and bound to frozen, read-only globals. */
  libraries?: ReadonlyArray<Library>
  /** Resource limits enforced on each execution. Time counts active time only, across every resume of a run. */
  limits?: ExecutionLimits
}

/** The Effect environment an execution needs: what the tools and the extensions' Effect globals require. */
export type Environment<Provided extends Record<string, unknown>, Extensions extends ReadonlyArray<Extension>> =
  | Services<Provided>
  | Extension.Services<Extensions[number]>

/** Options for one CodeMode execution. */
export type ExecuteOptions<
  Provided extends Record<string, unknown> = {},
  Extensions extends ReadonlyArray<Extension> = [],
> = Options<Provided, Extensions> & {
  /** Source for one program in the supported JavaScript subset. */
  code: string
  /** Read-only JSON values bound in the program's outer global scope (shadowable by top-level declarations). */
  bindings?: Readonly<Record<string, DataValue>>
}

/** A JSON value that can cross the confined interpreter boundary. */
export type DataValue = Schema.Json

/** Schema for a host tool input containing CodeMode source. */
export const Input = Schema.Struct({ code: Schema.String })
export type Input = typeof Input.Type

export const DiagnosticKind = Schema.Literals([
  "ParseError",
  "UnsupportedSyntax",
  "UnknownTool",
  "InvalidToolInput",
  "InvalidToolOutput",
  "InvalidDataValue",
  "ToolCallLimitExceeded",
  "TimeoutExceeded",
  "ToolFailure",
  "ExecutionFailure",
  "Truncated",
])
/** Stable categories produced by program, schema, tool, limit, and truncation diagnostics. */
export type DiagnosticKind = typeof DiagnosticKind.Type

export const Diagnostic = Schema.Struct({
  kind: DiagnosticKind,
  message: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ line: Schema.Number, column: Schema.Number })),
  suggestions: Schema.optionalKey(Schema.Array(Schema.String)),
})
/** A normalized program diagnostic safe to return across an agent tool boundary. */
export type Diagnostic = typeof Diagnostic.Type

const ToolCallSchema = Schema.Struct({ name: Schema.String })
export const Success = Schema.Struct({
  ok: Schema.Literal(true),
  value: Schema.Json,
  warnings: Schema.optionalKey(Schema.Array(Diagnostic)),
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  truncated: Schema.optionalKey(Schema.Boolean),
  toolCalls: Schema.Array(ToolCallSchema),
})
/** Successful execution after the result has crossed the plain-data boundary. */
export type Success = typeof Success.Type

export const Failure = Schema.Struct({
  ok: Schema.Literal(false),
  error: Diagnostic,
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  truncated: Schema.optionalKey(Schema.Boolean),
  toolCalls: Schema.Array(ToolCallSchema),
})
/** Failed execution with calls admitted before the diagnostic was produced. */
export type Failure = typeof Failure.Type

/** Schema for the structured success or diagnostic returned by CodeMode execution. */
export const Result = Schema.Union([Success, Failure])
/** Result of executing a CodeMode program. Program failures are data, not Effect failures. */
export type Result = typeof Result.Type

/** A run stopped by `program.suspend`: its whole state, to resume with `Runtime.resume`. */
export type Suspended = {
  readonly ok: "suspended"
  readonly state: Snapshot
}

/** How a run of a program ended: its result, or its saved state once suspended. */
export type Outcome = Result | Suspended

/** Reusable confined runtime over explicit tools and extensions. */
export type Runtime<R = never> = {
  readonly catalog: ReadonlyArray<ToolDescription>
  readonly execute: (
    code: string | Script,
    bindings?: Readonly<Record<string, DataValue>>,
    options?: RunOptions,
  ) => Effect.Effect<Result, never, R>
  /** A program ready to run once; nothing runs until `program.run()`. */
  readonly program: (
    code: string | Script,
    bindings?: Readonly<Record<string, DataValue>>,
    options?: ProgramOptions,
  ) => Program<R>
  /**
   * A suspended run (its `state`, or that state as bytes) as a program to continue in this runtime, which must be the
   * same build with the same extensions. The state is checked when it runs: `run()` fails with a `SnapshotError` when
   * it can't be resumed here.
   */
  readonly resume: (state: Snapshot | Uint8Array, options?: RunOptions) => Program<R, SnapshotError>
}

/**
 * One run of a program. `run()` runs it in the current fiber until it ends or is suspended, and owns its host
 * calls: interrupting `run()` interrupts them. A program runs once: running it again is a defect.
 */
export type Program<R = never, E = never> = {
  readonly run: () => Effect.Effect<Outcome, E, R>
  /**
   * Saves the run's state and stops it, at once, from another fiber: `run()` then returns the same `Suspended`, and so
   * does this. It fails with a `SuspendError`, leaving the run running, while a host call (tool, `search`, `fetch`, or
   * extension call) is in progress, or when the state can't be saved or is over `options.maxBytes`. A run that already
   * ended gives its result. Before `run()` starts, this waits for it to start.
   */
  readonly suspend: (options?: SuspendOptions) => Effect.Effect<Outcome, SuspendError>
}

const resolveExecutionLimits = (limits?: ExecutionLimits): ResolvedExecutionLimits => ({
  timeoutMs: validateLimit("timeoutMs", limits?.timeoutMs, 1),
  maxToolCalls: validateLimit("maxToolCalls", limits?.maxToolCalls, 0),
  maxOutputBytes: validateLimit("maxOutputBytes", limits?.maxOutputBytes, 0),
})

const validateLimit = (name: string, value: number | undefined, minimum: number) => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum)) {
    throw new RangeError(`${name} must be a safe integer greater than or equal to ${minimum}.`)
  }
  return value
}

/** Executes one Effect-native CodeMode program without constructing a reusable runtime. */
export const execute = <
  const Provided extends Record<string, unknown>,
  const Extensions extends ReadonlyArray<Extension> = [],
>(
  options: ExecuteOptions<Provided, Extensions>,
): Effect.Effect<Result, never, Environment<Provided, Extensions>> =>
  make(options).execute(options.code, options.bindings)

/** Creates an Effect-native runtime over explicit, schema-described tools and extensions. */
export function make<
  const Provided extends Record<string, unknown> = {},
  const Extensions extends ReadonlyArray<Extension> = [],
>(options: Options<Provided, Extensions> = {}): Runtime<Environment<Provided, Extensions>> {
  type R = Environment<Provided, Extensions>
  const prepared = ToolRuntime.prepare<R>((options.tools ?? {}) as Tools<Services<Provided>>)
  const limits = resolveExecutionLimits(options.limits)
  const hooks = options.hooks ?? {}
  const extensions: ReadonlyArray<Extension> = options.extensions ?? []
  const libraries = requireLibraries(options.libraries ?? [])
  const bound = new Set([...globalNames, "tools", "search"])
  for (const extension of extensions) {
    for (const name of Object.keys(extension.globals)) {
      if (bound.has(name)) throw new TypeError(`Extension "${extension.name}" global "${name}" is already defined.`)
      bound.add(name)
    }
  }
  for (const library of libraries) {
    if (bound.has(library.name)) throw new TypeError(`Library "${library.name}" global is already defined.`)
    bound.add(library.name)
  }
  const prelude = libraryPrelude(libraries)
  // One language runtime for each set of the runtime's extensions a run picks, made when first picked.
  const runtimes = new Map<string, Language.Runtime<R>>()
  const runtimeFor = (selected: ReadonlyArray<Extension> = extensions) => {
    for (const extension of selected) {
      if (!extensions.includes(extension)) {
        throw new TypeError(`Extension "${extension.name}" isn't one this runtime was made with.`)
      }
    }
    // In the runtime's order, so the same extensions picked in any order give the same globals, and resume alike.
    const picked = extensions.filter((extension) => selected.includes(extension))
    const key = picked.map((extension) => extensions.indexOf(extension)).join(",")
    const known = runtimes.get(key)
    if (known !== undefined) return known
    // The tools' and extensions' environment, which the language runtime can't infer through them.
    const made = Language.make({
      globals: (run) => ({
        ...ToolRuntime.globals(prepared, hooks, run, limits.maxToolCalls),
        ...Object.fromEntries(
          picked.flatMap((extension) =>
            Object.entries(extension.globals).map(([name, value]) => [
              name,
              extensionValue(extension, name, value, hooks, run),
            ]),
          ),
        ),
      }),
      // A later extension's module name wins over an earlier one's.
      modules: Object.assign({}, ...picked.map((extension) => extension.modules ?? {})),
      // psychoscript's maximum; real JSON such as accessibility trees nests past its default of 32.
      limits: { timeoutMs: limits.timeoutMs, maxOutputBytes: limits.maxOutputBytes, maxValueDepth: 256 },
      // Arguments cross as JSON would carry them: functions are left out and promises are awaited.
      translate: { functions: "drop", promises: "await" },
    }) as unknown as Language.Runtime<R>
    runtimes.set(key, made)
    return made
  }
  // A compiled `Script` has no prelude in it, so with libraries the program runs from its source with the prelude ahead.
  const program: Runtime<R>["program"] = (code, bindings, programOptions) =>
    reported(
      runtimeFor(programOptions?.extensions).program(
        prelude.lines === 0 ? code : prelude.text + (typeof code === "string" ? code : code.code),
        { bindings, runId: programOptions?.runId },
      ),
      prelude.lines,
    )
  return {
    get catalog() {
      return prepared.catalog
    },
    execute: (code, bindings, runOptions) =>
      Effect.suspend(() =>
        Effect.map(program(code, bindings, runOptions).run(), (ended): Result => {
          if (ended.ok !== "suspended") return ended
          return {
            ok: false,
            error: { kind: "ExecutionFailure", message: "The program suspended, which isn't supported here." },
            toolCalls: ToolRuntime.toolCalls(ended.state.header.metadata),
          }
        }),
      ),
    program,
    resume: (state, runOptions) => reported(runtimeFor(runOptions?.extensions).resume(state), prelude.lines),
  }
}

/**
 * An extension's global as host functions: each function, at any depth of a global object, fires the extension hooks
 * around its calls. A host function keeps its own options, so a `Host.fn`'s snapshot hooks, constructibility and
 * function-passing, a `Host.durableFn`'s start, wait and cancel, and a `Host.namespace`'s paths still apply. Other
 * values pass as they are.
 */
const extensionValue = <R>(
  extension: Extension,
  label: string,
  value: unknown,
  hooks: ToolRuntime.Hooks<R>,
  run: Run,
): unknown => {
  if (value instanceof Host.Fn) {
    const observing = observeHooks(extension, label, hooks, run)
    const made = lowered(value) as Host.Fn<unknown>
    return observing === undefined ? made : Host.observe(made, observing)
  }
  if (value instanceof Host.DurableFn) {
    const observing = observeHooks(extension, label, hooks, run)
    const made = lowered(value) as Host.DurableFn<unknown>
    return observing === undefined ? made : Host.observe(made, observing)
  }
  if (value instanceof Host.Namespace) {
    const observing = observeHooks(extension, label, hooks, run)
    const made = lowered(value) as Host.Namespace<unknown>
    return observing === undefined ? made : Host.observe(made, observing)
  }
  if (typeof value === "function") {
    const plain = extensionPlain(value)
    const observing = observeHooks(extension, label, hooks, run)
    return observing === undefined ? plain : Host.observe(plain, observing)
  }
  if (typeof value !== "object" || value === null) return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, extensionValue(extension, `${label}.${key}`, item, hooks, run)]),
  )
}

/** The extension hooks in the shape `Host.observe` takes, each call mapped to its extension invocation. */
const observeHooks = <R>(
  extension: Extension,
  label: string,
  hooks: ToolRuntime.Hooks<R>,
  run: Run,
): Host.ObserveHooks<R> | undefined => {
  const before = hooks["extension.before"]
  const after = hooks["extension.after"]
  if (before === undefined && after === undefined) return undefined
  // The same invocation reaches both hooks of a call, so a hook can find what its before recorded.
  const invocations = new WeakMap<Host.ObservedCall, ToolRuntime.ExtensionInvocation>()
  const invocation = (call: Host.ObservedCall): ToolRuntime.ExtensionInvocation => {
    const found = invocations.get(call)
    if (found !== undefined) return found
    // The key is not enumerable, so a hook that logs the call as JSON sees only what the program passed.
    const made = Object.defineProperty(
      { extension: extension.name, name: [label, ...call.path].join("."), args: call.args },
      "key",
      { value: call.key },
    ) as ToolRuntime.ExtensionInvocation
    invocations.set(call, made)
    return made
  }
  return {
    ...(before === undefined
      ? {}
      : { before: (call: Host.ObservedCall) => ToolRuntime.beforeOnce(run, call.key, before)!(invocation(call)) }),
    ...(after === undefined
      ? {}
      : { after: (call: Host.ObservedCall, result: Host.CallResult) => after(invocation(call), result) }),
  }
}

const AsyncFunction = (async () => {}).constructor

/**
 * Code Mode's lowering of a value `Host.observe` is about to observe: plain functions become host functions of Code
 * Mode's own kind, at any depth of properties or nested objects, so `Host.observe` finds host functions and keeps
 * their options. Psychoscript lowers a plain member as a `sync` function that takes functions instead.
 */
const lowered = (value: unknown): unknown => {
  if (value instanceof Host.Fn) {
    const properties = value.properties === undefined ? undefined : loweredMembers(value.properties)
    if (properties === value.properties) return value
    return new Host.Fn(
      value.run,
      value.type,
      value.idempotent,
      value.snapshot,
      value.constructible,
      value.takesFunctions,
      value.source ?? value.run,
      properties,
    )
  }
  if (value instanceof Host.DurableFn) {
    const properties = value.properties === undefined ? undefined : loweredMembers(value.properties)
    if (properties === value.properties) return value
    return new Host.DurableFn(value.start, value.wait, value.cancel, properties)
  }
  if (value instanceof Host.Namespace)
    return Host.namespace({
      keys: (path) => value.keys(path),
      resolve: (path) => lowered(value.resolve(path)) as Host.Fn<unknown> | Host.DurableFn<unknown> | Host.Failure,
    })
  if (typeof value === "function") return extensionPlain(value)
  if (typeof value !== "object" || value === null) return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  return loweredMembers(value as Readonly<Record<string, unknown>>)
}

/** Code Mode's lowering of a members object, unchanged when it holds no plain functions. */
const loweredMembers = (members: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
  let changed = false
  const entries = Object.entries(members).map(([key, item]) => {
    const next = lowered(item)
    if (next !== item) changed = true
    return [key, next] as const
  })
  return changed ? Object.fromEntries(entries) : members
}

/** A plain extension function as Code Mode's host function: asynchronous only when the function is `async`. */
const extensionPlain = (value: Function): Host.Fn<unknown> => {
  const entries = Object.entries(value as unknown as Readonly<Record<string, unknown>>)
  const properties = entries.length === 0 ? undefined : loweredMembers(Object.fromEntries(entries))
  return Host.fn((args: ReadonlyArray<unknown>) => value(...args), {
    type: value instanceof AsyncFunction ? "async" : "sync",
    source: value,
    ...(properties === undefined ? {} : { properties }),
  })
}

// A language program whose outcomes report the run's tool calls in place of its metadata, in a scope so extension
// finalizers always run when the program finishes, throws, times out, suspends, or is interrupted.
const reported = <R, E>(program: Language.Program<R, E>, preludeLines: number): Program<R, E> => ({
  run: () => Effect.map(program.run(), (ended) => outcome(ended, preludeLines)).pipe(Effect.scoped),
  suspend: (options) => Effect.map(program.suspend(options), (ended) => outcome(ended, preludeLines)),
})

// A run's outcome as Code Mode reports it: the tool calls in place of the run's metadata, and locations in the
// program's own lines rather than counting the library prelude.
const outcome = (ended: Language.Outcome, preludeLines: number): Outcome => {
  if (ended.ok === "suspended") return ended
  const { metadata, ...result } = ended
  const toolCalls = ToolRuntime.toolCalls(metadata)
  if (!result.ok) return { ...result, error: shiftLocation(diagnostic(result.error), preludeLines), toolCalls }
  const { warnings, ...value } = result
  return {
    ...value,
    ...(warnings && { warnings: warnings.map((entry) => shiftLocation(diagnostic(entry), preludeLines)) }),
    toolCalls,
  }
}

const shiftLocation = <
  D extends { readonly message: string; readonly location?: { readonly line: number; readonly column: number } },
>(
  entry: D,
  preludeLines: number,
): D => {
  if (preludeLines === 0) return entry
  // The language formats each frame's `<program>:line:column` into the message too, counting the prelude's lines.
  const message = entry.message.replace(/<program>:(\d+):(\d+)/g, (frame, line: string, column: string) =>
    Number(line) > preludeLines ? `<program>:${Number(line) - preludeLines}:${column}` : frame,
  )
  if (entry.location === undefined) return { ...entry, message }
  const { location, ...rest } = entry
  // A location inside the prelude is library code, which has no line in the program.
  if (location.line <= preludeLines) return { ...rest, message } as D
  return { ...rest, message, location: { ...location, line: location.line - preludeLines } } as D
}

const libraryNamePattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/

// Words a program cannot bind or reference as an identifier, including "this" (whose binding a library would
// silently overwrite).
const reservedLibraryNames: ReadonlySet<string> = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "new",
  "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "let", "static",
  "implements", "interface", "package", "private", "protected", "public",
  "arguments", "eval",
])

const requireLibraries = (libraries: ReadonlyArray<Library>): ReadonlyArray<Library> => {
  const seen = new Set<string>()
  for (const library of libraries) {
    if (!libraryNamePattern.test(library.name) || reservedLibraryNames.has(library.name))
      throw new TypeError(`Library name "${library.name}" must be a valid JavaScript identifier.`)
    if (library.version.length === 0) throw new TypeError(`Library "${library.name}" version must not be empty.`)
    if (library.source.trim().length === 0) throw new TypeError(`Library "${library.name}" source must not be empty.`)
    if (seen.has(library.name)) throw new TypeError(`Library "${library.name}" is already defined.`)
    seen.add(library.name)
  }
  return libraries
}

// The language runtime has no hook to bind program-side values before a run, so each library is evaluated as a
// frozen `const` ahead of the program's own code. Its lines are counted so diagnostics keep the program's lines.
const libraryPrelude = (libraries: ReadonlyArray<Library>) => {
  if (libraries.length === 0) return { text: "", lines: 0 }
  const text = libraries
    .map((library) => `const ${library.name} = Object.freeze((() => {\n${library.source}\n})());\n`)
    .join("")
  return { text, lines: text.split("\n").length - 1 }
}
