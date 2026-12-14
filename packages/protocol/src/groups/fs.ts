import { FileSystem } from "@opencode/schema/filesystem"
import { Location } from "@opencode/schema/location"
import { NonNegativeInt, PositiveInt } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { FileNotFoundError, FileTooLargeError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

// The page ceiling for directory listings, mirroring the find cap of 200:
// one request must not be able to materialise a whole directory.
const ListLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(200))

const ListQuery = Schema.Struct({
  ...LocationQuery.fields,
  path: Schema.String.pipe(Schema.optional).annotate({
    description: "An absolute path or a path relative to the requested location. Defaults to the location directory.",
  }),
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(ListLimit), Schema.optional).annotate({
    description: "Maximum number of entries to return, at most 200. Defaults to 100.",
  }),
  offset: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt), Schema.optional).annotate({
    description:
      "Number of entries to skip in the directories-first sorted order before the page starts. Defaults to 0.",
  }),
})

const WriteQuery = Schema.Struct({
  ...LocationQuery.fields,
  path: Schema.String.annotate({
    description:
      "An absolute path or a path relative to the requested location. The target must be inside the requested location or the server-advertised OpenCode temporary root; outside paths are rejected. Missing parent directories are created for allowed paths.",
  }),
})

const WatchPayload = Schema.Struct({
  path: Schema.String.annotate({ description: "A file path relative to the requested location." }),
})

// The page ceiling for file finds, mirroring the session-list cap of 200:
// one request must not be able to materialise the whole file index.
const FindLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(200))

const FindQuery = Schema.Struct({
  ...LocationQuery.fields,
  query: FileSystem.FindInput.fields.query,
  type: FileSystem.FindInput.fields.type,
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(FindLimit), Schema.optional).annotate({
    description: "Maximum number of entries to return, at most 200. Defaults to 50.",
  }),
})

export const FileSystemGroup = HttpApiGroup.make("server.fs")
  .add(
    HttpApiEndpoint.get("fs.read", "/api/fs/read/*", {
      query: LocationQuery,
      success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      error: [FileNotFoundError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "fs.read",
          summary: "Read file",
          description:
            "Stream one file relative to the requested location with ETag, Last-Modified, and single-range HTTP Range support (206 Partial Content, 416 Range Not Satisfiable, and 304 Not Modified; multi-range and malformed Range headers fall back to 200).",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("fs.list", "/api/fs/list", {
      query: ListQuery,
      success: Location.response(Schema.Array(FileSystem.Entry)),
      error: [FileNotFoundError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "fs.list",
          summary: "List directory",
          description:
            "List direct children using an absolute path or a path relative to the requested location, including parents and siblings outside its directory. Entry paths remain relative to the requested location; listing does not switch locations. Results are paged in a deterministic directories-first sorted order: limit (default 100, at most 200) bounds the page and offset skips entries before it, so a page shorter than the limit marks the end of the listing and a full page may be followed by more entries at offset + limit.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("fs.find", "/api/fs/find", {
      query: FindQuery,
      success: Location.response(Schema.Array(FileSystem.Entry)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "fs.find",
          summary: "Find files",
          description: "Find recursively ranked filesystem entries relative to the requested location.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("fs.write", "/api/experimental/fs/write", {
      query: WriteQuery,
      payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      success: Location.response(FileSystem.Write),
      error: [FileTooLargeError, FileNotFoundError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fs.write",
          summary: "Write file",
          description:
            "Write the raw request body to a path inside the requested location or the server-advertised OpenCode temporary root, creating parent directories, and return the resolved absolute path. Other targets are rejected with 404; bodies over 10 MiB are rejected with 413 before any directory or file is created. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("fs.watch", "/api/experimental/fs/watch", {
      query: LocationQuery,
      payload: WatchPayload,
      success: HttpApiSchema.NoContent,
      error: [FileNotFoundError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fs.watch",
          summary: "Watch file",
          description:
            "Watch one file relative to the requested location for 24 hours, publishing filesystem.changed on that location when it changes. Watching an already watched file resets its expiry. Paths follow read confinement. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.delete("fs.unwatch", "/api/experimental/fs/watch", {
      query: LocationQuery,
      payload: WatchPayload,
      success: HttpApiSchema.NoContent,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fs.unwatch",
          summary: "Unwatch file",
          description:
            "Stop watching one file relative to the requested location. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "filesystem",
      description: "Experimental location-scoped filesystem routes.",
    }),
  )
