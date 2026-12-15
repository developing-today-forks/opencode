# Local repository content search

## Contract

Repository content retrieval uses **75% BM25 /25% local Snowflake Arctic**, with per-query
min/max normalization of each signal. Tool-name discovery remains BM25. This is the repository
retriever, not a replacement for exact `grep`, filename `glob`/`fs.find`, or web search.

Drewry approved the blend on 2026-12-14. The evidence and its limits are in
[the retrieval rerun](https://github.com/dezren39/darwin-nix/pull/2559); the implementation is tracked
in [#3208](https://github.com/developing-today-forks/opencode/issues/3208). The rerun supports this
blend as a candidate, not a general claim that embeddings beat lexical search for every query.

## Persistence and identity

The private, rebuildable index belongs at `Global.data/repo-search/index.sqlite` (normally
`~/.local/share/opencode/repo-search/index.sqlite`). It must not attach to `opencode.db`, install
session migrations, or use session tables. The runtime-neutral `#sqlite` adapter owns its SQL
connection. Database, WAL and SHM files contain source text and receive owner-only permissions.

- A root is the actual canonical checkout or explicitly selected reference root and environment,
  not the shared project ID or main checkout. Two dirty sibling worktrees remain distinct sources.
- A document is content-addressed by relative path, complete file content hash and chunker version.
  Identical documents share their chunks and FTS rows across roots. A root keeps only a light
  path-to-document mapping and freshness metadata; hundreds of sibling worktrees must not duplicate
  their source text or FTS index.
- Vectors are content-addressed by exact embedding input and vector-space identity. The identity
  includes model/snapshot fingerprint, dimensions, and document/query preprocessing versions.
  Never mix a replacement snapshot or another vector width with existing vectors.
- Publishing a revision is atomic. An interrupted or incomplete scan cannot delete unseen files or
  mark itself complete. Committed file/chunk/vector progress survives restart; unfinished work is
  selected again without requiring a transient in-memory queue.
- On active use, remove roots not searched for **14 days**, and prune roots confirmed deleted.
  Garbage-collect documents, chunks, FTS rows and vectors when no live mapping references them.
  A permission or traversal error is not proof that a root was deleted. There is no idle GC timer.

## Activation and freshness

Activate a root when an agent first uses repository content search. "Everything" means every
eligible docs/code file in a searched root, not every checkout in the home directory. Only local,
available environments qualify initially. References declare candidate roots, not blanket permission
to ingest logs, session databases or credentials.

Watch before enumeration. Recursive watcher callbacks only mark dirty paths; a bounded dirty set
collapses overflow into one full-reconciliation marker. Normal changes hash/rechunk only changed
files. Rename is remove/add, reusing identical documents/vectors. Ignore-policy and branch/checkout
changes request a name reconciliation; unchanged file hashes retain their embeddings.

An authoritative inventory is uncapped, NUL-delimited and no-follow, honors ignore rules, and
distinguishes complete traversal from partial/error output. The capped filename finder is not an
inventory. Stream all eligible UTF-8 text, including long JSON lines, into resumable chunks rather
than silently dropping the tail. Exclude secret-bearing paths, generated/dependency artifacts,
binaries/media, invalid UTF-8 and nonregular files. Revalidate canonical containment and checked
file identity when opening data. Filename filtering does not guarantee that source code contains
no embedded secrets; all indexed content remains local and private.

On startup/reactivation, reconcile before claiming full freshness. Watcher loss degrades freshness;
the next active search reconciles instead of running periodic scans. No scan/embedding retry loop
continues merely because durable work exists while the machine is idle.

The foreground reconciliation wait is capped at five seconds, after which the answer is explicitly
warming and covers only committed progress. This bounds the reconciliation wait, not native model
inference: a running native batch is not preemptible. A failed reconciliation must not label the
previous complete scan as current.

Lexical scanning checks activity before each entry and between read pieces in both hashing and
ingestion. A foreground caller without an active Session may make progress while its timed wait is
open; missing-root recovery shares the same monotonic five-second deadline. Once no foreground waiter or
requesting Session remains active, scanning records a resumable partial pause, rolls back an
unfinished file, retains completed files and unseen old mappings, and does no pruning or embedding.
A new search or Session-start event resumes the dirty root by stat without rehashing committed files.
Expected snapshot-inspection failures likewise stay typed pauses or lexical fallbacks, not defects
that terminate the root worker.

A watched change during a reused query removes the reuse claim and degrades freshness, even if a
background pass has already cleared the dirty marker. Directory-only watch events invalidate eligible
descendants regardless of whether the directory name looks like an excluded file. Complete traversal
with unreadable files is partial content coverage; the raw traversal status remains `complete`.

## Retrieval and resource bounds

The first implementation uses SQLite FTS5 BM25 for path/body lexical retrieval and exact streamed
cosine ranking over current document chunks. FTS5 is a repository-specific lexical implementation;
it is not a modification of Code Mode's tool ranker, nor a claim to exactly reproduce the benchmark's
tool-ranker adaptation. Known-answer repository fixtures must exercise the complete production path.

BM25 term statistics belong to the shared, deduplicated chunk corpus. The root filters returned files
and the per-query normalization population, not inverse document frequencies. Indexing unrelated new
content can therefore change a root's lexical ranking. The rerun likewise passed the complete index
to its lexical ranker while filtering candidate files by root; root-local IDF invariance is not assumed.

Initial bounds are **2,000 UTF-8 bytes per content chunk**, **8 inputs and 16 KiB of input text per
background batch**. These are conservative engineering defaults, not measured optimums. Bound
database pages and result snippets too; do not retain all bodies or vectors in JavaScript. At 768
float32 values, each vector is 3,072 bytes: 100,000 unique chunks require about 293 MiB of vector
payload, before source/FTS/SQLite overhead. This is arithmetic sizing, not a measured repository size.

Reuse the native broker merged in #3184. It must dispatch **one active native batch globally**, prefer
waiting interactive queries over the next background batch, and retire one snapshot worker before
loading another. A running ONNX call is not preemptible; cancellation must not release its permit
until the call settles or its worker exits. Preserve the existing process-based idle reaping, which
is what releases native resident memory. Do not start a worker per repository.

Before each background batch, require at least **30% available memory and 2 GiB**. On macOS use the
memory-pressure signal rather than claiming `os.freemem()` measures reclaimable memory. Unknown or
low memory pauses durable work and ends the drain; retry on new activity, not an idle polling timer.
This is admission control, not a hard post-allocation memory guarantee.

`LOCAL_EMBED_SNAPSHOT` can select an existing local Arctic snapshot. Search does not download one;
a missing or unusable snapshot produces explicitly labeled lexical-only results instead.
The verified package is immutable and its int8 graph is self-contained. Fingerprinting covers the
configured graph, tokenizer files and the conventional `${graph}_data` companion, not arbitrary ONNX
external-data manifests (#3234). Mutable internal-link ABA during loading (#3233) and suspended
split-profile lease takeover (#3235) remain explicit follow-ups, not guarantees of this default slice.

## Agent surface and disable

Expose a native `repo_search({ query, path?, limit? })` tool, available to Explore as well as general
agents. Return bounded file/line snippets plus explicit current/partial/stale/failed coverage and the
method actually used. Missing local models or memory admission can produce labeled lexical-only
results; never substitute remote or fake vectors. Exact claims are verified with `read`/`grep`.

`experimental.repo_search` controls this surface through `Flag.enabled("repo_search")`. Its narrow,
tested default-on exception fulfills the operator's release-default-on decision; other flags retain
their existing defaults. Explicit config/environment disables win. Disable removes the tool from new
snapshots, refuses old executors, releases watchers and stops indexing without deleting unrelated
settings or changing existing search tools. No new HTTP endpoint is required for this first surface.

Default-on flags inherit their last explicit per-key setting: a global `repo_search: false` is not
reset by an unrelated project's `experimental` block or a config wildcard. An explicit project key
can override it, and environment flags keep their existing higher priority. Other experimental
settings and ordinary default-off flags retain their existing whole-block resolution behavior.

## Acceptance evidence

Automated checks need independent oracles: known-answer retrieval and blend-weight mutation;
changed-file-only embedding; kill/reopen/resume; worktree isolation; complete/partial scan handling;
eligibility and confinement; no idle work; serialized query-priority dispatch; idle process release;
disable/re-enable; and shared document/chunk/FTS counts plus real SQLite bytes with ten sibling roots.
Eviction and unreferenced-vector collection use a controlled clock, not a fourteen-day wait.

Real native model tests additionally report OS child-process/RSS evidence. Tool/agent integration
requires an actual tool snapshot/execution check; a pure score-fusion unit test is not that evidence.
Deployment, Nix builds and service restarts remain the lead's separate responsibility.
