#!/usr/bin/env bun
/**
 * Regression net for the workflow policies that until now were
 * convention only (#1406):
 *
 *   1. No workflow triggers on `pull_request` or `pull_request_target`.
 *      The no-PR-trigger policy (PR #1401) exists so a fork PR can never
 *      run code with this repo's credentials; CI runs on push to main,
 *      on a schedule, and by hand instead.
 *   2. Every workflow declares `workflow_dispatch`, so any workflow can
 *      be run by hand when its automatic triggers are not enough.
 *   3. Every job declares `timeout-minutes`, so a hung job cannot burn a
 *      runner until the platform default (360 minutes) kills it. This
 *      half of the policy already regressed twice and was caught by hand
 *      both times (#1326, #1184). Reusable-workflow callers cannot declare
 *      a timeout of their own, so only the called workflow owns timeouts;
 *      caller jobs are instead checked against GitHub's allowed-key list.
 *   4. Every workflow declares a top-level `permissions:` mapping in the
 *      least-privilege posture (#1503): without one, the GITHUB_TOKEN
 *      silently receives the permissive default grant and nothing flags
 *      the drift. Scope keys must be GitHub's documented set and levels
 *      read/write/none; the scalar shorthands (`write-all`, `read-all`)
 *      are not a mapping and never satisfy this. `write` is allowed only
 *      on `contents` (publishing and branch maintenance need it); every
 *      other existing write grant and every existing job-level
 *      `permissions:` block is a named, scope-level exception below, not
 *      a pattern to copy — job-level blocks replace the top level
 *      wholesale on GitHub's side, so new code declares permissions once,
 *      at the top. Exceptions are ratcheted: one whose grant or job block
 *      has been removed is itself a violation, so the baseline only shrinks.
 *   5. Workflow `uses:` entries cannot load actions remotely from
 *      developing-today/code. Those actions must be checked out under
 *      `.pm-central` and referenced locally to avoid runner staging errors.
 *
 * Trigger matching is by exact key: `pull_request_review_comment` and
 * `issue_comment` are different events, not PR triggers — opencode.yml
 * carries both and is compliant. The trigger list comes from the parsed
 * YAML, never from text search, so a workflow that merely mentions
 * `pull_request` in a comment or a step (review.yml's steps read
 * `github.event.pull_request`) is not flagged.
 *
 * YAML handling: the `on:` value arrives in string form (`on: push`),
 * list form (`on: [push, workflow_dispatch]`), or map form (the usual
 * shape). Under a YAML 1.1 parser the unquoted key `on` parses as the
 * boolean `true`, so the trigger map is looked up under `on`, `true`,
 * and `"true"` alike; Bun.YAML keeps `on` a string, and the other two
 * lookups keep this gate correct if the parser ever changes.
 *
 * Usage:
 *   bun run script/check-workflows.ts   # exit 1 listing policy violations
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, sep } from "node:path"

export const WORKFLOWS_DIR = ".github/workflows"

export const FORBIDDEN_TRIGGERS = ["pull_request", "pull_request_target"] as const

export const REQUIRED_TRIGGER = "workflow_dispatch"

export const REUSABLE_WORKFLOW_CALLER_KEYS = new Set([
  "name",
  "uses",
  "with",
  "secrets",
  "strategy",
  "needs",
  "if",
  "concurrency",
  "permissions",
  "cache-mode",
])

/** GitHub's documented top-level permission scopes. */
export const PERMISSION_SCOPES = new Set([
  "actions",
  "artifact-metadata",
  "attestations",
  "checks",
  "code-quality",
  "contents",
  "deployments",
  "discussions",
  "id-token",
  "issues",
  "packages",
  "pages",
  "pull-requests",
  "repository-projects",
  "security-events",
  "statuses",
  "vulnerability-alerts",
])

export const PERMISSION_LEVELS = new Set(["read", "write", "none"])

type PermissionLevel = "read" | "write" | "none"
type JobPermissionBaseline = Readonly<Record<string, PermissionLevel>>
type JobPermissionExceptions = Readonly<Record<string, Readonly<Record<string, JobPermissionBaseline>>>>

const REMOTE_CODE_ACTION_PREFIX = "developing-today/code/.github/actions/"

/** The one scope any workflow may hold at `write` without an exception. */
export const WRITE_PERMITTED_SCOPES = new Set(["contents"])

/**
 * Existing non-`contents` write grants, by workflow file basename and
 * scope (#1503 baseline). Each is load-bearing today — OIDC publishing
 * and sync jobs — and each is expected to disappear, never to be joined
 * by new entries: new write grants beyond `contents` need a policy
 * change, not a baseline edit. The release.yml, release-process-daemon.yml,
 * deploy-*.yml and nightly-beta.yml entries came in with the 2026-11-22
 * anomalyco/opencode dev sync, which replaced publish.yml, containers.yml
 * and the single-job deploys with split build/deploy jobs; those jobs are
 * all guarded to anomalyco/opencode and do not run in this fork.
 */
export const PERMISSION_WRITE_EXCEPTIONS: Record<string, ReadonlySet<string>> = {
  "agents.yml": new Set(["id-token"]),
  "check-test.yml": new Set(["checks"]),
  "jules-daily-upstream-sync.yml": new Set(["pull-requests", "issues"]),
  "main-broken.yml": new Set(["issues"]),
  "repo-sweeper.yml": new Set(["issues", "pull-requests"]),
}

/**
 * Existing job-level `permissions:` blocks, by workflow file basename,
 * job name, and maximum scope level (#1503 baseline): the sync and gate
 * jobs that predate the top-level posture. New jobs inherit the top level
 * instead, and existing blocks may only shrink within these grants.
 */
export const JOB_PERMISSION_EXCEPTIONS: JobPermissionExceptions = {
  "agents.yml": {
    scheduled: { "id-token": "write", contents: "read" },
  },
  "check-test.yml": {
    "ci-fix": { "id-token": "write", issues: "read", contents: "read" },
  },
  "deploy-files.yml": {
    "files-deploy": { contents: "read", "id-token": "write" },
  },
  "deploy-site.yml": {
    "site-deploy": { contents: "read", "id-token": "write" },
  },
  "deploy-update.yml": {
    "update-deploy": { contents: "read", "id-token": "write" },
  },
  "deploy.yml": {
    "legacy-deploy": { contents: "read", "id-token": "write" },
    "data-deploy": { contents: "read", "id-token": "write" },
  },
  "jules-daily-upstream-sync.yml": {
    "daily-upstream-sync": { "id-token": "write", contents: "write", "pull-requests": "write", issues: "write" },
  },
  "main-broken.yml": {
    watch: { "id-token": "write", contents: "read", actions: "read", issues: "write" },
  },
  "opencode.yml": {
    opencode: { "id-token": "write", contents: "read", "pull-requests": "read", issues: "read" },
  },
  "release-process-daemon.yml": {
    release: { contents: "write", "id-token": "write", attestations: "write" },
  },
  "release-ai-rs.yml": {
    publish: { contents: "read", "id-token": "write" },
  },
  "release.yml": {
    verify: { contents: "read", checks: "write" },
    "verify-cli-rs": { contents: "read" },
    "verify-nix-hashes": { contents: "read" },
    tag: { contents: "read", "id-token": "write" },
    "sign-windows-helpers": { contents: "read", "id-token": "write" },
    "sign-macos": { contents: "read", "id-token": "write" },
    "sign-windows": { contents: "read", "id-token": "write" },
    "sign-engines-macos": { contents: "read", "id-token": "write" },
    "sign-engines-windows": { contents: "read", "id-token": "write" },
    "sign-desktop-macos": { contents: "read", "id-token": "write" },
    "sign-desktop-windows-app": { contents: "read", "id-token": "write" },
    "sign-desktop-windows": { contents: "read", "id-token": "write" },
    "publish-docker": { contents: "read", packages: "write" },
    "publish-cli": { contents: "read", "id-token": "write", attestations: "write" },
    "publish-engines": { contents: "read", "id-token": "write" },
    "publish-desktop": { contents: "read", "id-token": "write" },
    "publish-homebrew": { contents: "read", "id-token": "write" },
    "publish-aur": { contents: "read", "id-token": "write" },
    "publish-github-release": { contents: "write" },
    "publish-discord": { contents: "read", "id-token": "write" },
    "publish-version-pr": { contents: "write", "pull-requests": "write" },
    "revoke-engine": { contents: "read", "id-token": "write" },
    "revoke-desktop": { contents: "read", "id-token": "write" },
    "set-staging": { contents: "read", "id-token": "write" },
  },
  "review.yml": {
    "check-guidelines": { contents: "read", "pull-requests": "write" },
  },
  "triage-pr-standards.yml": {
    "check-standards": { contents: "read", "pull-requests": "write" },
    "check-compliance": { contents: "read", "pull-requests": "write" },
  },
}

export interface Violation {
  readonly file: string
  readonly rule: string
  readonly job?: string
  readonly detail: string
}

type Parsed = Record<string, unknown>

const isRecord = (value: unknown): value is Parsed =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Parse one workflow file's YAML source. */
export function parseWorkflow(source: string): Parsed {
  const parsed: unknown = Bun.YAML.parse(source)
  if (!isRecord(parsed)) throw new Error("workflow YAML did not parse to a mapping")
  return parsed
}

/**
 * The workflow's trigger names, from any `on:` shape. Exact keys only:
 * a map contributes its keys, a list its entries, a string itself.
 */
export function triggerNames(workflow: Parsed): string[] {
  // A boolean `true` key (the YAML 1.1 reading of `on`) stringifies to
  // "true" in a JS object, so the second lookup covers that quirk.
  const on = workflow["on"] ?? workflow["true"]
  if (typeof on === "string") return [on]
  if (Array.isArray(on)) return on.filter((entry): entry is string => typeof entry === "string")
  if (isRecord(on)) return Object.keys(on)
  return []
}

function remoteCodeActionUses(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(remoteCodeActionUses)
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, entry]) => {
    if (key === "uses" && typeof entry === "string" && entry.toLowerCase().startsWith(REMOTE_CODE_ACTION_PREFIX))
      return [entry]
    return remoteCodeActionUses(entry)
  })
}

/** Every policy violation in one parsed workflow, in rule order. */
export function workflowViolations(file: string, workflow: Parsed): Violation[] {
  const violations: Violation[] = []
  for (const action of remoteCodeActionUses(workflow))
    violations.push({
      file,
      rule: "no-remote-code-actions",
      detail: `uses remote action ${action}; check out developing-today/code at .pm-central and reference it locally`,
    })
  const triggers = triggerNames(workflow)
  for (const trigger of FORBIDDEN_TRIGGERS) {
    if (triggers.includes(trigger))
      violations.push({
        file,
        rule: "no-pr-trigger",
        detail: `triggers on ${trigger}; workflows run on push, schedule, or dispatch, never on pull requests (#1401)`,
      })
  }
  // A workflow_call-only workflow is a building block: its callers own how it is started.
  if (!triggers.includes(REQUIRED_TRIGGER) && !(triggers.length === 1 && triggers[0] === "workflow_call"))
    violations.push({
      file,
      rule: "require-workflow-dispatch",
      detail: `does not declare ${REQUIRED_TRIGGER}; every workflow must be runnable by hand`,
    })
  const base = file.split("/").at(-1) ?? file
  const writeExceptions = PERMISSION_WRITE_EXCEPTIONS[base] ?? new Set<string>()
  const grantedWrite = new Set<string>()
  const permissions = workflow["permissions"]
  if (permissions === undefined)
    violations.push({
      file,
      rule: "require-top-level-permissions",
      detail:
        "does not declare top-level permissions; the GITHUB_TOKEN would receive the permissive default grant (#1503)",
    })
  else {
    const result = validatePermissions(file, permissions, writeExceptions)
    violations.push(...result.violations)
    for (const scope of result.grantedWrite) grantedWrite.add(scope)
  }
  for (const scope of writeExceptions)
    if (!grantedWrite.has(scope))
      violations.push({
        file,
        rule: "stale-permission-exception",
        detail: `the ${scope}: write exception for this workflow is no longer used; remove it from PERMISSION_WRITE_EXCEPTIONS so the baseline only shrinks (#1503)`,
      })
  const jobExceptions = JOB_PERMISSION_EXCEPTIONS[base] ?? {}
  const jobsWithPermissions = new Set<string>()
  if (isRecord(workflow["jobs"])) {
    for (const [name, job] of Object.entries(workflow["jobs"])) {
      if (!isRecord(job)) continue
      if ("permissions" in job) {
        jobsWithPermissions.add(name)
        const baseline = jobExceptions[name]
        if (!baseline)
          violations.push({
            file,
            rule: "no-job-level-permissions",
            job: name,
            detail: `job ${name} declares its own permissions without a named baseline; a job-level block replaces the workflow's top-level grant wholesale (#1503)`,
          })
        const jobWriteExceptions = new Set(
          Object.entries(baseline ?? {})
            .filter(([scope, level]) => level === "write" && !WRITE_PERMITTED_SCOPES.has(scope))
            .map(([scope]) => scope),
        )
        const result = validatePermissions(file, job.permissions, jobWriteExceptions, name)
        violations.push(...result.violations)
        if (baseline && isRecord(job.permissions))
          for (const [scope, level] of Object.entries(job.permissions)) {
            if (!PERMISSION_SCOPES.has(scope) || typeof level !== "string" || !PERMISSION_LEVELS.has(level)) continue
            const allowed = baseline?.[scope]
            if (
              allowed === undefined ||
              (level === "write" && allowed !== "write") ||
              (level === "read" && allowed === "none")
            )
              violations.push({
                file,
                rule: "job-permissions-baseline",
                job: name,
                detail:
                  allowed === undefined
                    ? `job ${name} declares ${scope}: ${level}, which is not in its ${base} job-level permissions baseline (#1503)`
                    : `job ${name} declares ${scope}: ${level}, exceeding its ${base} job-level permissions baseline of ${allowed} (#1503)`,
              })
          }
      }
      if ("uses" in job) {
        for (const key of Object.keys(job)) {
          if (REUSABLE_WORKFLOW_CALLER_KEYS.has(key)) continue
          violations.push({
            file,
            rule: "reusable-workflow-caller-keys",
            job: name,
            detail: `job ${name} declares ${key}, which is not allowed on a reusable-workflow caller job`,
          })
        }
        continue
      }
      if (!("timeout-minutes" in job))
        violations.push({
          file,
          rule: "require-timeout-minutes",
          job: name,
          detail: `job ${name} does not declare timeout-minutes; a hung job would run to the 360-minute platform default (#1326, #1184)`,
        })
    }
  }
  for (const name of Object.keys(jobExceptions))
    if (!jobsWithPermissions.has(name))
      violations.push({
        file,
        rule: "stale-permission-exception",
        job: name,
        detail: `the job-level permissions exception for job ${name} is no longer used; remove it from JOB_PERMISSION_EXCEPTIONS so the baseline only shrinks (#1503)`,
      })
  return violations
}

function validatePermissions(
  file: string,
  permissions: unknown,
  writeExceptions: ReadonlySet<string>,
  job?: string,
): { violations: Violation[]; grantedWrite: Set<string> } {
  const violations: Violation[] = []
  const grantedWrite = new Set<string>()
  const subject = job ? `job ${job} ` : ""
  if (!isRecord(permissions)) {
    violations.push({
      file,
      rule: "permissions-mapping-form",
      ...(job ? { job } : {}),
      detail: `${subject}declares permissions as ${JSON.stringify(permissions)}; the scalar shorthand grants every scope at once and never satisfies the least-privilege posture (#1503)`,
    })
    return { violations, grantedWrite }
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (!PERMISSION_SCOPES.has(scope)) {
      violations.push({
        file,
        rule: "permissions-scope",
        ...(job ? { job } : {}),
        detail: `${subject}declares unknown permission scope ${scope}; keys must be GitHub's documented set (#1503)`,
      })
      continue
    }
    if (typeof level !== "string" || !PERMISSION_LEVELS.has(level)) {
      violations.push({
        file,
        rule: "permissions-level",
        ...(job ? { job } : {}),
        detail: `${subject}declares permission ${scope}: ${JSON.stringify(level)}; levels are read, write, or none (#1503)`,
      })
      continue
    }
    if (level !== "write") continue
    grantedWrite.add(scope)
    if (WRITE_PERMITTED_SCOPES.has(scope) || writeExceptions.has(scope)) continue
    violations.push({
      file,
      rule: "permissions-write-scope",
      ...(job ? { job } : {}),
      detail: job
        ? `job ${job} grants ${scope}: write without that scope in its named job-level baseline (#1503)`
        : `grants ${scope}: write at the top level; write is permitted only on contents — other scopes need a policy change, not a new grant (#1503)`,
    })
  }
  return { violations, grantedWrite }
}

/** Every policy violation in one workflow file's YAML source. */
export function sourceViolations(file: string, source: string): Violation[] {
  return workflowViolations(file, parseWorkflow(source))
}

/** Sorted repo-relative paths of the workflow files under `root`. */
export function workflowFiles(root: string): string[] {
  return readdirSync(join(root, WORKFLOWS_DIR), { withFileTypes: true })
    .filter((entry) => entry.isFile() && (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")))
    .map((entry) => join(WORKFLOWS_DIR, entry.name).split(sep).join("/"))
    .toSorted((a, b) => a.localeCompare(b))
}

/**
 * Stale-exception violations for baselined workflows that are absent
 * from the collected file set: when an excepted workflow is deleted or
 * renamed, its exception entries must not survive silently in the maps
 * (a later workflow reusing the filename would inherit the exemption).
 */
export function absentFileExceptions(files: string[]): Violation[] {
  const present = new Set(files.map((file) => file.split("/").at(-1) ?? file))
  const violations: Violation[] = []
  for (const [base, scopes] of Object.entries(PERMISSION_WRITE_EXCEPTIONS))
    if (!present.has(base))
      violations.push({
        file: `${WORKFLOWS_DIR}/${base}`,
        rule: "stale-permission-exception",
        detail: `the ${[...scopes].join(", ")} write exception(s) for this workflow match no file in ${WORKFLOWS_DIR}; remove them from PERMISSION_WRITE_EXCEPTIONS so the baseline only shrinks (#1503)`,
      })
  for (const [base, jobs] of Object.entries(JOB_PERMISSION_EXCEPTIONS))
    if (!present.has(base))
      violations.push({
        file: `${WORKFLOWS_DIR}/${base}`,
        rule: "stale-permission-exception",
        detail: `the job-level permissions exception(s) for job(s) ${Object.keys(jobs).join(", ")} match no file in ${WORKFLOWS_DIR}; remove them from JOB_PERMISSION_EXCEPTIONS so the baseline only shrinks (#1503)`,
      })
  return violations
}

/** Every policy violation in every workflow file under `root`. */
export function collectViolations(root: string): { files: string[]; violations: Violation[] } {
  const files = workflowFiles(root)
  const violations = files.flatMap((file) => sourceViolations(file, readFileSync(join(root, file), "utf8")))
  violations.push(...absentFileExceptions(files))
  return { files, violations }
}

function main() {
  const root = join(import.meta.dir, "..")
  const { files, violations } = collectViolations(root)
  if (violations.length) {
    for (const violation of violations)
      console.error(
        `Workflow policy violation in ${violation.file}${violation.job ? ` (job ${violation.job})` : ""} [${violation.rule}]: ${violation.detail}.`,
      )
    process.exit(1)
  }
  console.log(
    `All ${files.length} workflows in ${WORKFLOWS_DIR} follow the workflow policies (no PR triggers, ${REQUIRED_TRIGGER} declared, timeout-minutes on every non-reusable job, allowlisted reusable-workflow callers, top-level permissions mapping, baselined job-level permissions, no remote developing-today/code actions).`,
  )
}

if (import.meta.main) main()
