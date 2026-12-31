import { FileAccess } from "@opencode/core/file-access"
import { Shell } from "@opencode/core/shell"
import { Location } from "@opencode/core/location"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { ServiceUnavailableError, ShellNotFoundError } from "@opencode/protocol/errors"
import { Api } from "../api"
import { response } from "../location"
import { interactiveOrigin } from "../interactive-token"

export const ShellHandler = HttpApiBuilder.group(Api, "server.shell", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "shell.list",
        Effect.fnUntraced(function* () {
          const shell = yield* Shell.Service
          return yield* response(shell.list())
        }),
      )
      .handle(
        "shell.create",
        Effect.fnUntraced(function* (ctx) {
          const shell = yield* Shell.Service
          const location = yield* Location.Service
          const request = yield* HttpServerRequest.HttpServerRequest
          const access = yield* FileAccess.Service
          const cwd = ctx.payload.cwd || location.directory
          return yield* response(
            access.resolve({ path: cwd, kind: "directory" }).pipe(
              Effect.flatMap((target) =>
                shell.create({
                  ...ctx.payload,
                  cwd: target.absolute,
                  environment: target.environment,
                  origin: interactiveOrigin(request.headers),
                }),
              ),
              Effect.mapError((error) => new ServiceUnavailableError({ message: error.message, service: "shell" })),
            ),
          )
        }),
      )
      .handle(
        "shell.get",
        Effect.fnUntraced(function* (ctx) {
          const shell = yield* Shell.Service
          return yield* response(
            shell
              .get(ctx.params.id)
              .pipe(
                Effect.catchTag(
                  "Shell.NotFoundError",
                  () =>
                    new ShellNotFoundError({ id: ctx.params.id, message: `Shell command not found: ${ctx.params.id}` }),
                ),
              ),
          )
        }),
      )
      .handle(
        "shell.output",
        Effect.fnUntraced(function* (ctx) {
          const shell = yield* Shell.Service
          return yield* response(
            shell
              .output(ctx.params.id, { cursor: ctx.query.cursor, limit: ctx.query.limit })
              .pipe(
                Effect.catchTag(
                  "Shell.NotFoundError",
                  () =>
                    new ShellNotFoundError({ id: ctx.params.id, message: `Shell command not found: ${ctx.params.id}` }),
                ),
              ),
          )
        }),
      )
      .handle(
        "shell.remove",
        Effect.fnUntraced(function* (ctx) {
          const shell = yield* Shell.Service
          yield* shell
            .remove(ctx.params.id)
            .pipe(
              Effect.catchTag(
                "Shell.NotFoundError",
                () =>
                  new ShellNotFoundError({ id: ctx.params.id, message: `Shell command not found: ${ctx.params.id}` }),
              ),
            )
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
