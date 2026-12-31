import { FileSystem } from "@opencode/core/filesystem"
import { Instance } from "@opencode/core/instance/service"
import { Session } from "@opencode/core/session"
import { SessionAsset } from "@opencode/core/session/asset"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Global } from "@opencode/util/global"
import { SessionContextUsage } from "@opencode/core/session/context-usage"
import { SessionStats } from "@opencode/core/session/stats"
import { SessionActivity } from "@opencode/core/session/activity"
import { Database } from "@opencode/core/database/database"
import { SessionTitle } from "@opencode/core/session/title"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { Form } from "@opencode/core/form"
import { DateTime, Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { SessionMediaMessageResponse } from "@opencode/protocol/groups/message"
import { SessionMediaInboxResponse } from "@opencode/protocol/groups/session"
import { Api } from "../api"
import { wantsMediaRefs } from "../media-uri"
import {
  ConflictError,
  CommandNotFoundError,
  FormAlreadySettledError,
  FormInvalidAnswerError,
  FormNotFoundError,
  InvalidRequestError,
  InvalidCursorError,
  InstructionEntryNotFoundError,
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionBusyError,
  SkillNotFoundError,
  UnknownError,
} from "@opencode/protocol/errors"
import { AbsolutePath } from "@opencode/core/schema"
import { locationErrors } from "../location"
import { interactiveOrigin } from "../interactive-token"
import { failedMessageDecode, failedSnapshot, missingMessage, missingSession, skillLoadFailed } from "./session-error"

const promptErrors = {
  "Session.AttachmentError": (error: Session.AttachmentError) =>
    new InvalidRequestError({ message: error.message, field: "files" }),
  "Session.SkillNotFoundError": (error: Session.SkillNotFoundError) =>
    new InvalidRequestError({ message: `Skill not found: ${error.skill}`, field: "skills" }),
  "Skill.LoadError": skillLoadFailed,
}

function missingForm(id: Form.ID) {
  return new FormNotFoundError({ id, message: `Form not found: ${id}` })
}

export const SessionHandler = HttpApiBuilder.group(Api, "server.session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const database = yield* Database.Service
    const transfer = yield* SessionTransfer.Service
    const instructions = yield* InstructionEntry.Service
    const instances = yield* Instance.Service
    const assets = yield* SessionAsset.Service
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    // The route has no Location of its own, so the flag is read from the server's base configuration, as machines' is.
    const assetsEnabled = Flag.enabled("session_asset").pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))),
      Effect.orElseSucceed(() => false),
    )
    const requireSession = (sessionID: Session.ID) =>
      session.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    // Question escalation (#1884): a session may see and answer pending forms
    // owned by itself or any descendant, so a subsession's question is
    // answerable by its parent and passes up the ancestry to the root/client.
    // Form stays tree-agnostic; the ancestry walk lives here in the server
    // handler, resolved through the Session service's parent chain.
    const descendantIDs = Effect.fnUntraced(function* (rootID: string) {
      // Non-session ids (e.g. the "global" location pseudo-session) have no subtree.
      if (!rootID.startsWith("ses")) return [] as Session.ID[]
      const ids: Session.ID[] = []
      const seen = new Set<string>([rootID])
      const queue: Session.ID[] = [Session.ID.make(rootID)]
      while (queue.length > 0) {
        const current = queue.shift() as Session.ID
        // session.list is paginated: an omitted limit uses the core default
        // page (50) and a non-empty page always carries a next cursor, so a
        // single call silently drops every child past the first page — and
        // that child's whole subtree with it (#2832). Follow every page for
        // this parent: a short page is the last one, and a repeated cursor
        // stops the walk instead of looping.
        const pageSize = 50
        const seenCursors = new Set<string>()
        let cursor: Session.ListCursor | undefined
        while (true) {
          const page = yield* session
            .list(cursor === undefined ? { parentID: current, limit: pageSize } : { cursor, limit: pageSize })
            .pipe(Effect.orElseSucceed(() => ({ data: [] as const, cursor: { next: undefined } })))
          for (const child of page.data) {
            if (seen.has(child.id)) continue
            seen.add(child.id)
            ids.push(child.id)
            queue.push(child.id)
          }
          const next = page.cursor.next
          if (next === undefined || page.data.length < pageSize || seenCursors.has(next)) break
          seenCursors.add(next)
          cursor = next
        }
      }
      return ids
    })
    const ownsForm = Effect.fnUntraced(function* (sessionID: string, ownerID: Form.Info["sessionID"]) {
      if (ownerID === sessionID) return true
      if (!sessionID.startsWith("ses") || !ownerID.startsWith("ses")) return false
      const seen = new Set<string>([ownerID])
      let current = ownerID
      while (true) {
        const info = yield* session.get(Session.ID.make(current)).pipe(Effect.orElseSucceed(() => undefined))
        if (!info?.parentID) return false
        if (info.parentID === sessionID) return true
        if (seen.has(info.parentID)) return false
        seen.add(info.parentID)
        current = info.parentID
      }
    })
    const withLiveLocation = <A, R>(
      info: Session.Info,
      effect: Effect.Effect<A, Session.NotFoundError | Session.MessageDecodeError, R>,
    ) =>
      Effect.gen(function* () {
        const read = effect.pipe(
          Effect.catchTag("Session.NotFoundError", missingSession),
          Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
        )
        if (instances.live && !(yield* instances.live(info))) return yield* read
        return yield* read.pipe(
          instances.provide(info),
          Effect.catchIf(
            (error): error is FileSystem.DirectoryNotFoundError => error instanceof FileSystem.DirectoryNotFoundError,
            () => read,
          ),
        )
      })
    const requireOwnedForm = Effect.fnUntraced(function* (sessionID: Form.Info["sessionID"], formID: Form.ID) {
      const form = yield* Form.Service
      const info = yield* form.get(formID).pipe(Effect.catchTag("Form.NotFoundError", () => missingForm(formID)))
      if (!(yield* ownsForm(sessionID, info.sessionID))) return yield* missingForm(formID)
      return { form, info }
    })
    const busySession = (error: Session.BusyError) =>
      new SessionBusyError({
        sessionID: error.sessionID,
        message: `Session is busy: ${error.sessionID}`,
      })
    const closedSession = (error: Session.ClosedError) =>
      new ConflictError({
        resource: error.sessionID,
        message: error.message,
      })
    const pendingMutation = (effect: ReturnType<typeof session.cancelInbox>, conflict: string) =>
      effect.pipe(
        Effect.catchTag("Session.NotFoundError", missingSession),
        Effect.catchTag(
          "Session.InboxConflictError",
          (error) => new ConflictError({ resource: error.inboxID, message: `${conflict}: ${error.inboxID}` }),
        ),
        Effect.as(HttpApiSchema.NoContent.make()),
      )

    return handlers
      .handle(
        "session.list",
        Effect.fnUntraced(function* (ctx) {
          return yield* session
            .list(ctx.query)
            .pipe(
              Effect.catchTag(
                "Session.InvalidListCursorError",
                (error) => new InvalidCursorError({ message: error.message }),
              ),
            )
        }),
      )
      .handle(
        "session.stats",
        Effect.fnUntraced(function* (ctx) {
          const timezone = ctx.query.timezone ?? "UTC"
          yield* Effect.try({
            try: () => new Intl.DateTimeFormat("en-US", { timeZone: timezone }),
            catch: () => new InvalidRequestError({ message: `Invalid time zone: ${timezone}` }),
          })
          return {
            data: yield* SessionStats.get({
              from: ctx.query.from,
              to: ctx.query.to,
              projectID: ctx.query.project,
              timezone,
              tools: ctx.query.tools,
            }).pipe(
              // SessionStats.InvalidRangeError has exactly two causes, and
              // its from/to fields separate them: a reversed or empty range
              // (from >= to), or a span over the service cap (#959). Report
              // the actual cause — an over-wide span used to be mislabelled
              // as a reversed range (#1000).
              Effect.mapError(
                (error) =>
                  new InvalidRequestError({
                    message:
                      error.from >= error.to
                        ? "Stats range must end after it starts"
                        : `Stats range is too wide: the maximum span is ${SessionStats.MaxSpanDays} days`,
                  }),
              ),
            ),
          }
        }),
      )
      .handle(
        "session.activity",
        Effect.fn(function* (ctx) {
          return { data: yield* SessionActivity.activity(database.db, ctx.query).pipe(Effect.orDie) }
        }),
      )
      .handle(
        "session.create",
        Effect.fnUntraced(function* (ctx) {
          if (ctx.query.directory !== undefined && ctx.payload.parentID !== undefined)
            return yield* new InvalidRequestError({
              message:
                "The directory query parameter cannot be combined with parentID: a child session inherits its parent's location.",
              field: "directory",
            })
          return {
            data: yield* session
              .create({
                id: ctx.payload.id,
                title: ctx.payload.title,
                agent: ctx.payload.agent,
                model: ctx.payload.model,
                metadata: ctx.payload.metadata,
                permissions: ctx.payload.permissions,
                subagentPolicy: ctx.payload.subagentPolicy,
                detached: ctx.payload.detached,
                ...(ctx.payload.parentID === undefined
                  ? {
                      location:
                        ctx.payload.location ??
                        (ctx.query.directory === undefined
                          ? { directory: AbsolutePath.make(process.cwd()) }
                          : { directory: ctx.query.directory }),
                    }
                  : { parentID: ctx.payload.parentID }),
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "Session.AlreadyExistsError",
                  (error) =>
                    new ConflictError({
                      message: `Session already exists with different create fields: ${error.sessionID}`,
                      resource: error.sessionID,
                    }),
                ),
                Effect.catchTag(
                  "ModelGovernance.DeniedError",
                  (error) => new InvalidRequestError({ message: error.message }),
                ),
                Effect.catchTag(
                  "Session.FolderNotFoundError",
                  (error) => new InvalidRequestError({ message: error.message }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.import",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* transfer
              .import({
                data: { info: ctx.payload.info, messages: ctx.payload.messages },
                location: ctx.payload.location ?? { directory: AbsolutePath.make(process.cwd()) },
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "SessionTransfer.ImportConflictError",
                  (error) =>
                    new ConflictError({
                      message: `Session already exists: ${error.sessionID}`,
                      resource: error.sessionID,
                    }),
                ),
                Effect.catchTag(
                  "SessionTransfer.MessageConflictError",
                  // Only the message IDs conflict; the destination session row was never created.
                  (error) =>
                    new ConflictError({
                      message: `Session messages already exist: ${error.sessionID}`,
                      resource: error.sessionID,
                    }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.export",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* transfer
              .export({ sessionID: ctx.params.sessionID, sanitize: ctx.query.sanitize })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
              ),
          }
        }),
      )
      .handle(
        "session.active",
        Effect.fnUntraced(function* () {
          const active = yield* session.active
          return {
            data: Object.fromEntries(Array.from(active, (sessionID) => [sessionID, { type: "running" as const }])),
          }
        }),
      )
      .handle(
        "session.get",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .get(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.view",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .view({ sessionID: ctx.params.sessionID, idle: DateTime.toEpochMillis(ctx.payload.idle) })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.remove",
        Effect.fnUntraced(function* (ctx) {
          yield* session.remove(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.environment",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .environment({ sessionID: ctx.params.sessionID, variables: ctx.payload.variables })
            .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.fork",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session.fork({ sessionID: ctx.params.sessionID, before: ctx.payload.before }).pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.MessageNotFoundError", missingMessage),
              Effect.catchTag(
                "ModelGovernance.DeniedError",
                (error) => new InvalidRequestError({ message: error.message }),
              ),
              Effect.catchTag(
                "Session.ForkEmptyError",
                (error) => new InvalidRequestError({ message: error.message, kind: "empty_session" }),
              ),
            ),
          }
        }),
      )
      .handle(
        "session.side.create",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session.createSide({ sessionID: ctx.params.sessionID, question: ctx.payload.question }).pipe(
              Effect.catchIf(
                (error) => error._tag !== "Session.NotFoundError",
                (error) =>
                  new InvalidRequestError({
                    message: error.message,
                    ...(error._tag === "Session.ForkEmptyError" ? { kind: "empty_session" } : {}),
                  }),
              ),
              Effect.catchTag("Session.NotFoundError", missingSession),
            ),
          }
        }),
      )
      .handle(
        "session.side.list",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .listSides(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.side.metadata",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          const mainSessionID = info.fork && (yield* session.sideParent(info.id))
          return { data: mainSessionID ? { mainSessionID, agent: info.agent, model: info.model } : null }
        }),
      )
      .handle(
        "session.switchAgent",
        Effect.fnUntraced(function* (ctx) {
          yield* session.switchAgent({ sessionID: ctx.params.sessionID, agent: ctx.payload.agent }).pipe(
            Effect.catchTag("Session.NotFoundError", missingSession),
            Effect.catchTag(
              "ModelGovernance.DeniedError",
              (error) => new InvalidRequestError({ message: error.message }),
            ),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.switchModel",
        Effect.fnUntraced(function* (ctx) {
          yield* session.switchModel({ sessionID: ctx.params.sessionID, model: ctx.payload.model }).pipe(
            Effect.catchTag("Session.NotFoundError", missingSession),
            Effect.catchTag(
              "ModelGovernance.DeniedError",
              (error) => new InvalidRequestError({ message: error.message }),
            ),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.routeTarget.list",
        Effect.fn(function* (ctx) {
          return {
            data: yield* session
              .routeTargets(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.routeTarget.set",
        Effect.fn(function* (ctx) {
          // Pools are registered by the model-routes config plugin, which loads asynchronously; like every handler
          // this answers with what is loaded now, so a client sets a target once its pools are listed.
          yield* session
            .routeTarget({ sessionID: ctx.params.sessionID, routeID: ctx.payload.routeID, target: ctx.payload.target })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag(
                "Session.RouteTargetError",
                (error) => new InvalidRequestError({ message: error.message }),
              ),
            )
          return {
            data: yield* session
              .routeTargets(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.update",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          if (ctx.payload.title !== undefined) {
            if (ctx.payload.title) {
              yield* session
                .rename({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
                .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
            } else {
              yield* SessionTitle.Service.use((title) => title.generate(ctx.params.sessionID)).pipe(
                instances.provide(info),
                locationErrors,
              )
            }
          }
          if (ctx.payload.metadata !== undefined)
            yield* session
              .setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.permissions !== undefined)
            yield* session
              .setPermissions({ sessionID: ctx.params.sessionID, permissions: ctx.payload.permissions })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.subagentPolicy !== undefined)
            yield* session
              .setSubagentPolicy({ sessionID: ctx.params.sessionID, subagentPolicy: ctx.payload.subagentPolicy })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.archived === true)
            yield* session
              .archive(ctx.params.sessionID, { time: ctx.payload.experimental?.archivedAt })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (ctx.payload.archived === false)
            yield* session
              .unarchive(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.move",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .move({
              sessionID: ctx.params.sessionID,
              directory: ctx.payload.directory,
              delivery: ctx.payload.delivery,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.DestinationNotFoundError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Directory does not exist: ${error.directory}` })),
              ),
              Effect.catchTag("Session.DestinationNotDirectoryError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Not a directory: ${error.directory}` })),
              ),
              Effect.catchTag("Session.DestinationUnavailableError", (error) =>
                Effect.fail(new InvalidRequestError({ message: `Directory is unavailable: ${error.directory}` })),
              ),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.prompt",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .prompt({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                text: ctx.payload.text,
                files: ctx.payload.files,
                agents: ctx.payload.agents,
                skills: ctx.payload.skills,
                metadata: ctx.payload.metadata,
                delivery: ctx.payload.delivery,
                resume: ctx.payload.resume,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.PromptConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Prompt message ID conflicts with an existing durable record: ${error.messageID}`,
                      resource: error.messageID,
                    }),
                  ),
                ),
                Effect.catchTags(promptErrors),
                locationErrors,
              ),
          }
        }),
      )
      .handle(
        "session.command",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .command({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                command: ctx.payload.name,
                text: ctx.payload.text,
                files: ctx.payload.files,
                agents: ctx.payload.agents,
                skills: ctx.payload.skills,
                delivery: ctx.payload.delivery,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.CommandConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Command input ID conflicts with an existing durable record: ${error.inputID}`,
                      resource: error.inputID,
                    }),
                  ),
                ),
                Effect.catchTag("Command.NotFoundError", (error) =>
                  Effect.fail(
                    new CommandNotFoundError({
                      command: error.command,
                      message: error.message,
                    }),
                  ),
                ),
                locationErrors,
              ),
          }
        }),
      )
      .handle(
        "session.skill",
        Effect.fnUntraced(function* (ctx) {
          yield* session
            .skill({
              sessionID: ctx.params.sessionID,
              skill: ctx.payload.id,
              resume: ctx.payload.resume,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.ClosedError", closedSession),
              Effect.catchTag("Session.SkillNotFoundError", (error) =>
                Effect.fail(new SkillNotFoundError({ skill: error.skill, message: `Skill not found: ${error.skill}` })),
              ),
              Effect.catchTag("Skill.LoadError", skillLoadFailed),
              locationErrors,
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.synthetic",
        Effect.fnUntraced(function* (ctx) {
          const data = yield* session
            .synthetic({
              id: ctx.payload.id,
              sessionID: ctx.params.sessionID,
              text: ctx.payload.text,
              description: ctx.payload.description,
              metadata: ctx.payload.metadata,
              delivery: ctx.payload.delivery,
              resume: ctx.payload.resume,
            })
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.SyntheticConflictError", (error) =>
                Effect.fail(
                  new ConflictError({
                    message: `Synthetic input ID conflicts with an existing durable record: ${error.inputID}`,
                    resource: error.inputID,
                  }),
                ),
              ),
            )
          return { data }
        }),
      )
      .handle(
        "session.shell",
        Effect.fnUntraced(function* (ctx) {
          const request = yield* HttpServerRequest.HttpServerRequest
          return {
            data: yield* session
              .shell({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                command: ctx.payload.command,
                delivery: ctx.payload.delivery,
                // Same interactive-token gate as the other user-origin launch routes (#3227).
                origin: interactiveOrigin(request.headers),
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.ShellConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Shell input ID conflicts with an existing durable record: ${error.inputID}`,
                      resource: error.inputID,
                    }),
                  ),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.compact",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .compact({ sessionID: ctx.params.sessionID, id: ctx.payload.id, delivery: ctx.payload.delivery })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.ClosedError", closedSession),
                Effect.catchTag("Session.CompactionConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Compaction input ID conflicts with an existing durable record: ${error.inputID}`,
                      resource: error.inputID,
                    }),
                  ),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.wait",
        Effect.fnUntraced(function* (ctx) {
          yield* session.wait(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.revert.stage",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.stage", {
            sessionID: ctx.params.sessionID,
            messageID: ctx.payload.messageID,
            files: ctx.payload.files,
          })
          return {
            data: yield* session.revert
              .stage({ ...ctx.params, ...ctx.payload })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageNotFoundError", missingMessage),
                Effect.catchTag("Session.BusyError", busySession),
                Effect.catchTag("Snapshot.Error", failedSnapshot("stage session revert", ctx.params.sessionID)),
                locationErrors,
              ),
          }
        }),
      )
      .handle(
        "session.revert.clear",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.clear", { sessionID: ctx.params.sessionID })
          yield* session.revert
            .clear(ctx.params.sessionID)
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.BusyError", busySession),
              Effect.catchTag("Snapshot.Error", failedSnapshot("clear session revert", ctx.params.sessionID)),
              locationErrors,
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.revert.commit",
        Effect.fnUntraced(function* (ctx) {
          yield* Effect.log("session.revert.commit", { sessionID: ctx.params.sessionID })
          yield* session.revert
            .commit(ctx.params.sessionID)
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.BusyError", busySession),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.contextUsage",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          return {
            data: yield* withLiveLocation(
              info,
              SessionContextUsage.get({
                sessionID: ctx.params.sessionID,
                topItems: ctx.query.topItems,
                includeText: ctx.query.includeText,
              }),
            ),
          }
        }),
      )
      .handle(
        "session.contextRaw",
        Effect.fnUntraced(function* (ctx) {
          const info = yield* requireSession(ctx.params.sessionID)
          return {
            data: yield* withLiveLocation(
              info,
              SessionContextUsage.raw({ sessionID: ctx.params.sessionID, includePrompt: ctx.query.includePrompt }),
            ),
          }
        }),
      )
      .handle(
        "session.asset",
        Effect.fnUntraced(function* (ctx) {
          // Off, nothing is indexed: the indexer only follows sessions this route listed.
          if (!(yield* assetsEnabled))
            return yield* new ServiceUnavailableError({
              message: "Session assets are off. Turn on the session_asset flag.",
              service: "session_asset",
            })
          return yield* assets.list(yield* requireSession(ctx.params.sessionID), ctx.query)
        }),
      )
      .handle(
        "session.context",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session
              .context(ctx.params.sessionID)
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.MessageDecodeError", failedMessageDecode),
              ),
          }
        }),
      )
      .handle(
        "session.diff",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* session.diff({ sessionID: ctx.params.sessionID, ...ctx.query }).pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.MessageNotFoundError", missingMessage),
              Effect.catchTag(
                "Session.TurnRangeError",
                (error) => new InvalidRequestError({ message: error.message, field: error.field }),
              ),
              // Corrupt persisted location data is server state, not a repairable client request.
              Effect.catchTag("Session.MalformedLocationError", (error) => {
                const ref = `err_${crypto.randomUUID().slice(0, 8)}`
                return Effect.logError("failed to decode session diff location", { cause: error, ref }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref }),
                    ),
                  ),
                )
              }),
              Effect.catchTag("Snapshot.Error", failedSnapshot("diff session turn", ctx.params.sessionID)),
              locationErrors,
            ),
          }
        }),
      )
      .handle(
        "session.inbox.list",
        Effect.fnUntraced(function* (ctx) {
          if (wantsMediaRefs(ctx.request))
            return yield* HttpServerResponse.schemaJson(SessionMediaInboxResponse)({
              data: yield* session
                .inboxWithRefs(ctx.params.sessionID)
                .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
            }).pipe(Effect.orDie)
          return {
            data: yield* session
              .inbox(ctx.params.sessionID)
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.inbox.cancel",
        Effect.fnUntraced(function* (ctx) {
          return yield* pendingMutation(
            session.cancelInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID }),
            "Pending input cannot be cancelled",
          )
        }),
      )
      .handle(
        "session.inbox.update",
        Effect.fnUntraced(function* (ctx) {
          return yield* pendingMutation(
            ctx.payload.delivery === "steer"
              ? session.steerInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID })
              : session.queueInbox({ sessionID: ctx.params.sessionID, inboxID: ctx.params.inboxID }),
            `Pending input cannot change to ${ctx.payload.delivery}`,
          )
        }),
      )
      .handle(
        "session.instructions.entry.list",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          return { data: yield* instructions.list(ctx.params.sessionID) }
        }),
      )
      .handle(
        "session.instructions.entry.put",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          yield* instructions.put({ sessionID: ctx.params.sessionID, key: ctx.params.key, value: ctx.payload.value })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.instructions.entry.remove",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          yield* instructions.remove({ sessionID: ctx.params.sessionID, key: ctx.params.key }).pipe(
            Effect.catchTag(
              "InstructionEntry.NotFoundError",
              (error) =>
                new InstructionEntryNotFoundError({
                  key: error.key,
                  message: `Instruction entry not found: ${error.key}`,
                }),
            ),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.generate",
        Effect.fnUntraced(function* (ctx) {
          const result = yield* Effect.catchTags(
            session.generate({ sessionID: ctx.params.sessionID, ...ctx.payload }),
            { "Session.NotFoundError": missingSession, ...promptErrors },
            (error) => new ServiceUnavailableError({ message: error.message, service: "session generation" }),
          )
          return { data: result }
        }),
      )
      .handle(
        "session.log",
        Effect.fnUntraced(function* (ctx) {
          yield* session.get(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return session
            .log({ sessionID: ctx.params.sessionID, after: ctx.query.after, follow: ctx.query.follow })
            .pipe(Stream.orDie)
        }),
      )
      .handle(
        "session.interrupt",
        Effect.fnUntraced(function* (ctx) {
          yield* requireSession(ctx.params.sessionID)
          return {
            interrupted: yield* session.interrupt(ctx.params.sessionID, {
              resume: ctx.query.resume,
              force: ctx.query.force,
            }),
          }
        }),
      )
      .handle(
        "session.background",
        Effect.fnUntraced(function* (ctx) {
          yield* session.background(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.message",
        Effect.fnUntraced(function* (ctx) {
          yield* session.get(ctx.params.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
          if (wantsMediaRefs(ctx.request)) {
            const message = yield* session.messageWithRefs(ctx.params)
            if (message)
              return yield* HttpServerResponse.schemaJson(SessionMediaMessageResponse)({ data: message }).pipe(
                Effect.orDie,
              )
          } else {
            const message = yield* session.message(ctx.params)
            if (message) return { data: message }
          }
          return yield* new MessageNotFoundError({
            sessionID: ctx.params.sessionID,
            messageID: ctx.params.messageID,
            message: `Message not found: ${ctx.params.messageID}`,
          })
        }),
      )
      .handle(
        "session.form.list",
        Effect.fnUntraced(function* (ctx) {
          const form = yield* Form.Service
          const ids = [ctx.params.sessionID, ...(yield* descendantIDs(ctx.params.sessionID))]
          const grouped = new Map<string, Form.Info[]>()
          for (const id of ids) grouped.set(id, [])
          for (const entry of yield* form.list()) grouped.get(entry.sessionID)?.push(entry)
          return { data: ids.flatMap((id) => grouped.get(id) ?? []) }
        }),
      )
      .handle(
        "session.form.create",
        Effect.fnUntraced(function* (ctx) {
          const form = yield* Form.Service
          const created = yield* form
            .create({
              id: ctx.payload.id,
              sessionID: ctx.params.sessionID,
              title: ctx.payload.title,
              metadata: ctx.payload.metadata,
              fields: ctx.payload.fields,
            })
            .pipe(
              Effect.catchTags({
                "Form.AlreadyExistsError": (error) => new ConflictError({ resource: error.id, message: error.message }),
                "Form.InvalidFormError": (error) =>
                  new InvalidRequestError({ message: error.message, field: "fields" }),
              }),
            )
          return { data: created }
        }),
      )
      .handle(
        "session.form.get",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          const state = yield* owned.form
            .state(ctx.params.formID)
            .pipe(Effect.catchTag("Form.NotFoundError", () => missingForm(ctx.params.formID)))
          return { data: { ...owned.info, state } }
        }),
      )
      .handle(
        "session.form.reply",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          yield* owned.form.reply({ id: ctx.params.formID, answer: ctx.payload.answer }).pipe(
            Effect.catchTags({
              "Form.AlreadySettledError": (error) =>
                new FormAlreadySettledError({ id: error.id, message: error.message }),
              "Form.InvalidAnswerError": (error) =>
                new FormInvalidAnswerError({ id: error.id, message: error.message }),
              "Form.NotFoundError": () => missingForm(ctx.params.formID),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "session.form.cancel",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedForm(ctx.params.sessionID, ctx.params.formID)
          yield* owned.form.cancel(ctx.params.formID, { message: ctx.query.message }).pipe(
            Effect.catchTags({
              "Form.AlreadySettledError": (error) =>
                new FormAlreadySettledError({ id: error.id, message: error.message }),
              "Form.NotFoundError": () => missingForm(ctx.params.formID),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
