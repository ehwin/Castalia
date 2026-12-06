[中文](README.zh-CN.md) | **English**

# Castalia — a local memory engine (MCP stdio server)

**A standalone memory server for agent harnesses.** It speaks plain MCP over stdio, stores memories in local SQLite, and physically isolates data per *project × category*. Vector search uses `sqlite-vec`; the embedding backend is your choice (a local Ollama-compatible endpoint or any OpenAI-compatible API). Zero API cost on the storage side.

Current version **1.27.0**. There is exactly one version source: `VERSION` at the repo root. The build step (`scripts/gen_version.mjs`) turns it into `src/version.ts` — do not hand-edit the version anywhere else.

- **32** MCP tools, exposed in profiles (only 7 read-only tools are on by default)
- **31** TypeScript source files; 5 runtime dependencies: MCP SDK / better-sqlite3 / sqlite-vec / picomatch / zod
- Node.js **≥ 20** (native-module ABI is bound to the Node version used at install time)
- Works as a read/write memory store with no LLM at all; without an embedding backend it degrades to tag + lexical retrieval

Design details live in [docs/TECHNICAL.md](docs/TECHNICAL.md); install notes and pitfalls in [INSTALL.md](INSTALL.md). **Known limitations get their own section at the end** ([Known limitations](#known-limitations)) rather than being buried.

---

## Three-line start

```bash
npm install && npm run build      # build (output goes to dist/)
python scripts/smoke_test.py      # self-check: save / search / delete round trip, no embedding needed
node dist/index.js                # run directly (stdio), or wire it into an MCP client per §4
```

`dist/` is committed, so a fresh clone can run `node dist/index.js` without building. Re-run `npm run build` after editing source.

---

## Three repos

This repo is the **engine core**. The other two are shapes built on top of it and do not evolve the engine themselves.

| Repo | Role | Relation to this repo |
|---|---|---|
| **Castalia** (this repo) | Engine core: per-bank storage, hybrid retrieval, memory tiers, reflection and consolidation, instructions, web console | The only version anchor; `VERSION` is published from here |
| **Castalia-Full** | Core + cross-bank bus (federation `fedServer`, `reflect_all`, `memory_search_all`, aggregate star map) | Core files are synced *from* this repo by `sync_core.py`; only the bus modules are maintained there |
| **Castalia-Anima** | Core + affect layer (VAD write and decay, emotion-weighted retrieval, salience ranking, character layer) | Affect variant with its own engine line and version |

The rule is simple: **engine capability is implemented only here.** Any engine change appearing in Full or Anima is a downstream copy. The reverse also holds — affect-related tradeoffs do not get pushed back into this repo, which stays neutral.

---

## Capabilities

- **Per-bank storage**: `memory/<project>/<memType>/memory.sqlite` — project is the outermost level, with five category directories (user / feedback / project / reference / general) each backed by its own SQLite file. Backup, deletion and vector KNN never cross a project boundary.
- **Hybrid retrieval**: tag hits → lexical channel (CJK bigrams, so Chinese questions recall without vectors) → vector KNN → text fallback; ranked by similarity combined with time decay.
- **Memory tiers**: four closed usage types (user / feedback / project / reference) plus `general` as default. Project-scoped (`session_id` empty) and session-scoped rows are separate; session rolling state carries a TTL.
- **Heat and cold storage**: temporary memories promote automatically when accessed repeatedly; long-idle, low-importance ones go cold (down-weighted, never deleted).
- **Reflection**: inbound triage (LLM1) + incremental session reflection (every 5 turns or 4000 tokens) + startup daily reflection (LLM2) + deep reflection (full profile rebuild / dedup / relationship graph).
- **Consolidation**: sigmoid time decay + reference-count promotion + vector-preselected candidates decided by an LLM (merge and contradiction resolution).
- **Promotion loop closed** (v1.26): promote lands in the DB → **vectors are backfilled in the background immediately** (no restart or manual `reflect_batch_embed` needed) → **the promoted session lines are removed by content matching** (the rolling state is no longer wiped wholesale).
- **Multi-bank maintenance** (v1.26): consolidation / digest / expiry cleanup / startup reflection / startup consolidation all iterate "default bank + every bank present on disk"; one failing bank does not affect the others.
- **Three instruction layers**: global → user → project (increasing constraint) plus reusable rule groups, with recursive `@include` and glob path filtering.
- **Tool events**: "which command ran, exit code, first error line" recorded as searchable events. Not fed into reflection, no full output stored.
- **Configurable model and dimension**: switching embedding models is a config change; when the dimension or embedding space changes the index is rebuilt without losing text.
- **Observable degradation** (v1.26): auxiliary failures still never block the main path, but they are no longer silent — with `CASTALIA_DEBUG=1` every swallowed error prints a `[debug]` line with its location.
- **Web console**: a 3D galaxy view, an aggregate view and bank management. Static assets are bundled locally and work offline.

---

## Quick Start

### 1. Build and self-check

```bash
npm install            # better-sqlite3 / sqlite-vec are native; reinstall if you change Node version
npm run build          # refresh version.ts → tsc → dist/index.js
python scripts/smoke_test.py   # save / search / delete round trip, no embedding service needed
```

`smoke_test.py` runs a full MCP stdio round trip against a temporary bank and exits non-zero on the first mismatch. If the native module failed to build (`Cannot find module ... better_sqlite3.node`), see [INSTALL.md](INSTALL.md).

### 2. Embedding service (optional, needed for vector search)

Any Ollama-compatible `/api/embed` endpoint works — point at it and declare the model and dimension:

```bash
export OLLAMA_URL=http://127.0.0.1:11434
export EMBEDDING_MODEL=<your-model>
export EMBEDDING_DIM=<model-output-dim>    # omitted = 1024
```

The repo ships a local server (Windows script, needs Python and torch):

```bat
scripts\start-embed.bat        # listens on 127.0.0.1:11436, 1024 dims
```

The first start downloads model weights (~600 MB, takes minutes); afterwards it uses the local cache. For text-only retrieval set `EMBED_MODE=none` and the engine never calls an embedding endpoint.

### 3. LLM channel (optional)

Reflection and triage need an LLM. Configuration lives in `config.json` at the bank root (resolution order: `MEMORY_CONFIG` > `MEMORY_DB_DIR/config.json` > `./memory/config.json`):

```json
{
  "embedding": { "mode": "ollama", "ollama_url": "http://127.0.0.1:11436", "model": "your-embed-model", "dim": 1024 },
  "triage":    { "llm_url": "https://api.example.com/v1", "api_key": "sk-...", "model": "your-chat-model" },
  "reflect":   { "llm_url": "https://api.example.com/v1", "api_key": "sk-...", "model": "your-chat-model", "maxFacts": 15 }
}
```

- `config.json` only fills in **unset** environment variables. Explicit env vars always win, which prevents the classic "engine reads bank B while the console shows bank A" mix-up.
- `triage` falls back to the `reflect` channel when absent. With no key at all the service still reads and writes normally — it just skips reflection and triage.
- If you would rather not keep keys in plaintext: `node scripts/keygen.js` produces `keys.enc` + `keys.key` (AES-256-GCM), decrypted and injected at startup. Precedence is **env var > keys.enc > config.json**; a decryption failure falls back silently.
- Windows editors may write a UTF-8 BOM into `config.json`. It is stripped on read, so the whole config will not be silently ignored.

### 4. Wire it into an MCP client

```json
{
  "mcpServers": {
    "castalia": {
      "command": "node",
      "args": ["<repo>/dist/index.js"],
      "env": {
        "MEMORY_DB_DIR": "<repo>/memory",
        "MCP_TOOLS": "all",
        "EMBED_MODE": "ollama",
        "OLLAMA_URL": "http://127.0.0.1:11436",
        "EMBEDDING_MODEL": "<your-model>",
        "EMBEDDING_DIM": "1024"
      }
    }
  }
}
```

A template is in `mcp-config.example.json`. Restart the client and call any tool (for example `memory_save`) to confirm the handshake. In production, keep `MCP_TOOLS` at the default `agent` (read-only) and leave write access to the harness side.

### 5. Generate client config in one command

```bash
python scripts/setup.py            # list supported clients
python scripts/setup.py claude     # Claude Code → .mcp.json
python scripts/setup.py opencode   # OpenCode    → .opencode.json
python scripts/setup.py cursor     # Cursor      → .cursor/mcp.json
python scripts/setup.py vscode     # VS Code     → .vscode/mcp.json
python scripts/setup.py codex      # Codex CLI
python scripts/setup.py hermes     # Hermes Agent
python scripts/setup.py json       # print standard mcpServers JSON
```

The script detects the repo root, emits absolute paths and merges intelligently with existing config (your other server entries are preserved).

---

## Architecture

```
incoming conversation ──▶ auto_process
              │
              ├─① LLM1 triage (TRIAGE_*, falls back to REFLECT_*)
              │     text → user / feedback / project / reference
              │
              ├─▶ session buffer (5 turns or 4000 tokens, whichever first)
              │     background incremental reflection → durable items promoted to project scope
              │                                        (written synchronously, vectors backfilled)
              │                                      → rolling session state overwritten
              │                                      → promoted lines removed by content match + TTL sweep
              │
              └─▶ embedding (OLLAMA_URL / EMBEDDING_MODEL / EMBEDDING_DIM)

startup / periodic (CASTALIA_BACKGROUND_TASKS ≠ 0, iterating listAllProjects())
  ├─ daily reflection (≥24h since last and >5 unanalyzed)   LLM2
  ├─ deep reflection reflect_deep (full profile / dedup / graph)
  ├─ consolidation consolidate_deep (decay + reference promotion + LLM adjudication)
  ├─ missing-vector backfill, WAL checkpoint, expiry cleanup
  └─ optional HTTP health check (HEALTH_PORT)
```

All background work is asynchronous and failure only logs: a dead embedding service does not affect read/write, a dead LLM only skips reflection. Each bank is wrapped in its own try/catch — one bank's exception never interrupts maintenance for the others.

---

## Storage layout

```
memory/                              ← MEMORY_DB_DIR
  global.sqlite                      ← instruction L1/L2 + rule groups + project registry
  <project>/<memType>/memory.sqlite  ← one independent bank per project × category
  config.json                        ← embedding / triage / reflect config
  receipts/                          ← reflection receipts (input digest and actions per run)
  keys.enc, keys.key                 ← encrypted API keys (gitignored)
  project-<name>.sqlite              ← legacy single-bank layout, still readable
```

- Bank root defaults to `./memory`; `MEMORY_DB_DIR` can point anywhere. Backup is a directory copy.
- **What counts as a bank**: `listAllProjects()` = the default bank (`CASTALIA_PROJECT`) plus every bank directory that exists on disk (`memory/<project>/`, requiring a `.sqlite` inside). An empty directory is not a bank — maintenance will not create one for you.
- `MEMORY_DB_PATH` is the legacy single-bank compatibility mode; setting it explicitly warns and degrades to a single bank.
- WAL mode with a checkpoint every 30 minutes; bank files are fully portable once the process stops.
- `*.sqlite` / `keys.*` / `receipts/` are all gitignored.

---

## Layering & Retrieval

There is no "unclassified pile": two scopes × one usage dimension, and every row has a definite place.

| Dimension | Value | Meaning |
|---|---|---|
| Scope | `session_id` empty | Project-scoped: long-lived, outlives the session |
| Scope | `session_id` non-empty | Session-scoped: rolling state, swept after `SESSION_MEMORY_TTL_DAYS` (default 7) |
| Usage `mem_type` | user / feedback / project / reference | Four closed types; writes are forced into a Markdown structure (heading + body) |
| Usage `mem_type` | general | Default, no format enforced (events, metadata, etc.) |
| Tier `tier` | temporary / standard / critical | `temporary` has a 3-day TTL; `HEAT_PROMOTE_THRESHOLD` (5) accesses promote to `standard` |
| Status `status` | active / cold / superseded | 60 days unaccessed and importance < 0.6 → `cold`: down-weighted in search, not deleted |

**Retrieval is four channels merging**, not vector-only:

| Channel | Trigger | Purpose |
|---|---|---|
| Tag match | Always first | Zero embedding calls; returns immediately when good enough |
| Lexical | Alongside tags | CJK split into bigrams so natural questions still recall |
| Vector KNN | When the first two fall short of topK | `sqlite-vec` nearest neighbours, filtered by `SEARCH_MIN_SCORE` |
| Text fallback | KNN error / zero hits / missing vector | `LIKE` fallback, so "if the text is there, it can be found" |

Score = `0.65 × similarity + 0.35 × time decay`, with a general half-life of 30 days; conversation and session rows use a 10-day half-life so they sink naturally. **Time decay is currently anchored on `created_at`** (`last_accessed_at` is written but never read) — that is limitation #1 below, and changing it requires first deciding whether a system injection counts as a recall. Three retrieval profiles: `quick` (3 hits / 0.6), `balanced` (5 hits / 0.15, default), `deep` (10 hits / 0.1).

**Character isolation**: a single project may host several characters (different `character_id`). Retrieval returns "this character's own rows plus ownerless shared rows (`character_id` NULL or empty)" and filters out other characters in the same project — otherwise banks bleed into each other. Set `CASTALIA_STRICT_CHAR=1` to fall back to strict mode: only this character's rows.

**Injection side**: `memory_index` gives a 150-character summary index to save tokens; call `memory_get(id)` when details are needed. `memory_context` packs by section quota, cutting only at item boundaries and never mid-sentence; memories older than one day carry a "historical snapshot" warning.

**Pre-write gates**: the promotion path has three gates — reject when the text is too long or too low in information density, reject when it collides with a proper noun owned by another bank, reject when bigram Jaccard against same-bank same-type memories exceeds 0.72 (treated as no increment). Survivors then go through exact dedup.

---

## Reflection & Consolidation

| Stage | Trigger | Output |
|---|---|---|
| Inbound triage | Every `auto_process` | mem_type classification + delivery to the session buffer |
| Incremental reflection | Buffer hits 5 turns or 4000 tokens | Project-level promotion / session state overwrite, async and non-blocking |
| Daily reflection | ≥24h since last and >5 unanalyzed, at startup (per bank) | Profile update, fact extraction (≤15 SPO per run) |
| Deep reflection | `reflect_deep` / `reflect_auto` | Full rework: merge duplicates, fix the profile, rebuild relationships |
| Consolidation | >15 memories and ≥6h since last, at startup / every 24h (per bank) | Decay, reference promotion, LLM-adjudicated merges and contradiction resolution (atomic transaction) |
| Periodic reflection | `REFLECT_INTERVAL_HOURS > 0` | Run `reflect_auto` hourly (off by default) |

The promotion path deserves its own note (since v1.26) because it used to **silently lose data**:

1. **Write**: items passing the three gates are written synchronously into the project-level bank (`session_id = NULL`). Background reflection does not depend on the embedding service, so this step never waits on the network.
2. **Backfill vectors**: immediately after writing, each item is embedded in the background (`store.embedPromotedInBackground`); failures only log at debug level. If embeddings are off the whole step is skipped and behaviour matches the old version. No more waiting for a restart or calling `reflect_batch_embed` by hand.
3. **Remove lines**: the session snapshot is rolling text, one row per session. The old implementation deleted the whole row after a successful promotion — if the LLM returned no new snapshot that round, the entire rolling state was gone. Now each line is compared against the promoted text (normalized mutual containment / bigram Jaccard ≥ 0.6) and only absorbed lines are removed; the rest is written back unchanged. Short phrases (<5 characters or covering less than a third of the line) never claim a long line, and the row is only hard-deleted when everything in it was claimed (taking its vectors and edges with it).

Everything else:

- Without `REFLECT_LLM_API_KEY` the whole chain is skipped with one log line (naming the bank); storage is unaffected.
- Every reflection writes a receipt into `receipts/`, so "what changed this time" is auditable.
- Prompts can be overridden with `REFLECT_PROMPT_FILE` / `CONSOLIDATE_PROMPT_FILE` without touching source.
- LLM calls retry (3 by default) with a timeout (180s by default); failures back off per `REFLECT_FAIL_BACKOFF_HOURS`.

### Evidence vs. derived records (v1.27)

Reflection writes back three kinds of content. **"Cannot serve as evidence" and "cannot be found by a human" are different things**; only the former is made a hard boundary here:

| Kind | Source | Evidence chain (reflection/facts/consolidation/merge) | Retrieval and injection |
|---|---|---|---|
| Evidence | User writes, `conversation_log` | Allowed | Normal |
| Content-derived | `reflect_extract` / `reflect_merge` / `reflect_split` | Allowed (they *are* the memory body) | Normal |
| Narrative-derived | `reflect_summary` / `reflect_insight` | **Rejected** (must not feed back as evidence) | `memory_search` includes them but **down-weighted**; excluded from `memory_recent` injection |

Why narrative rows are not hard-isolated: a summary carries `metadata.role = 'navigation'` — it is a *navigation layer* compressed from conversation. A full survey (95 bank files / 9198 rows) found 802 narrative rows (8.7%), but highly concentrated: `lobehub/lobehub/general` 95%, `dsh/dsh/general` 90%, `hermes/hermes/general` 76%. Hard exclusion would cut recall in those three banks by more than half, while the original concern was "model self-description being treated as user fact", not "someone can find an outline they wrote".

Narrative-derived rows carry four fields when stored: `derived=1`, `generated_by`, `evidence_ids`, `evidence_key`. Rules:

- Hard exclusion from the evidence chain: never enters reflection input (`listAllMemories`, `listMemoriesForReflection`), never participates as a consolidation candidate, never serves as a `merge`/`split` source, never becomes a `facts` origin;
- Excluded from automatic injection: `memory_recent` (nothing goes into the prompt unless explicitly requested);
- Retrieval follows `derivedPolicy`: `demoted` (default — score × `DERIVED_RANK_PENALTY` = 0.75, flagged as `derived`) / `excluded` / `only`;
- Re-running the same evidence set (even if the model rephrases) reuses the same row — `evidence_key` is derived from the evidence set, and the `ux_memory_evidence_key` unique index covers cross-process races. **Exception**: `reflect_insight` represents "a set of independent assertions", so `evidence_key` folds the body into the key and lets distinct insights become separate rows (otherwise the second one onward would be swallowed as a retry).

`facts` origins are also no longer lost to NULL just because of a cross-memType foreign key: `source_memory_id` is only attached within the same bank (`general`); across banks the origin is expressed via `source_memory_source` + `source_memory_mem_type` + `evidence_ids`, and derived records are always rejected as origins.

**Crash recovery and concurrency**: the reflection input cursor is a persistent `(created_at, memType, rowid)` cursor (no longer an id string comparison). Before each batch a lease-style claim is taken (`process_claim` table, 15-minute TTL); a killed process has its expired lease reclaimed next round, and the cursor only advances after a successful write. With several bridges each running an engine process, only one executes a given evidence batch at a time. Observe with `derivedCount` from `stats_get` and `claimStats()` from `process_claims`.

Background timers (consolidation / digest / expiry cleanup) are all disabled by `CASTALIA_BACKGROUND_TASKS=0`; periodic reflection is already off by default (`REFLECT_INTERVAL_HOURS=0`).

---

## Environment variables

The engine reads **89** environment variables; the web console has **7** more (`WEB_PORT` / `NODE_BIN` / `CASTALIA_MCP` / `ANIMA_DIR` / `AGGREGATE_DIRS` / `FEDERATION_DIRS` / `GRAPH_SCOPE`), 96 in total. Only the ones worth touching are listed.

**Storage and instances**

| Variable | Default | Description |
|---|---|---|
| `MEMORY_DB_DIR` | `./memory` | Bank root — the physical carrier of everything |
| `MEMORY_CONFIG` | `<MEMORY_DB_DIR>/config.json` | Config file path (highest priority) |
| `CHAR_ID` | `default` | Instance / character partition; several instances can share one bank without mixing |
| `CASTALIA_PROJECT` | `default` | Default project namespace; maintenance builds its bank list from this plus the banks on disk |
| `MEMORY_DB_PATH` | — | Legacy single-bank path; warns when set explicitly |
| `CASTALIA_STRICT_CHAR` | off | `1` = character isolation in strict mode (own rows only) |

**Embedding**

| Variable | Default | Description |
|---|---|---|
| `EMBED_MODE` | `ollama` | `none` text-only / `ollama` local endpoint / `api` OpenAI-compatible |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Embedding endpoint (the bundled service listens on 11436) |
| `EMBEDDING_MODEL` | `yuan-embedding-2.0-zh` | Model name; **must be set explicitly when switching**, otherwise the model recorded in the bank is reused |
| `EMBEDDING_DIM` / `VEC_DIM` | `1024` | Vector dimension, equivalent to `embedding.dim` in `config.json` |
| `EMBEDDING_API_KEY` | — | Required for `EMBED_MODE=api` (without a key the index is not cleared) |
| `EMBED_TIMEOUT_MS` | `30000` | Per-request embedding timeout |

**LLM channels**

| Variable | Default | Description |
|---|---|---|
| `REFLECT_LLM_URL` / `_MODEL` | `https://api.deepseek.com/v1` / `deepseek-chat` | Reflection channel (LLM2), any OpenAI-compatible endpoint |
| `REFLECT_LLM_API_KEY` | — | Unset = reflection and consolidation are disabled |
| `TRIAGE_LLM_URL` / `_MODEL` / `_API_KEY` | falls back to `REFLECT_*` | Triage channel (LLM1) |
| `REFLECT_LLM_RETRIES` / `_TIMEOUT_MS` | `3` / `180000` | Retry count and timeout in milliseconds |

**Tiers and lifecycle**

| Variable | Default | Description |
|---|---|---|
| `BUFFER_SIZE` / `BUFFER_TOKENS` | `5` / `4000` | Dual thresholds for incremental reflection (whichever hits first) |
| `SESSION_MEMORY_TTL_DAYS` | `7` | Sweep window for orphaned session memories |
| `HEAT_PROMOTE_THRESHOLD` | `5` | Accesses before `temporary` promotes to `standard` |
| `COLD_AFTER_DAYS` / `COLD_MAX_IMPORTANCE` | `60` / `0.6` | The two conditions for going cold |

**Retrieval and context**

| Variable | Default | Description |
|---|---|---|
| `SEARCH_MIN_SCORE` | `0.15` | Minimum score for the `balanced` profile |
| `HALF_LIFE_HOURS` | `720` | General time-decay half-life (30 days) |
| `EPHEMERAL_HALF_LIFE_HOURS` | `240` | Short half-life for conversation / session rows |
| `DERIVED_RANK_PENALTY` | `0.75` | Ranking discount for narrative-derived rows (summary/insight); `1` = no discount |
| `MEMORY_CONTEXT_BUDGET` | `24000` | Total character budget for `memory_context` |

**Reflection and consolidation**

| Variable | Default | Description |
|---|---|---|
| `REFLECT_MIN_GAP_HOURS` / `_MIN_UNANALYZED` | `24` / `5` | The two startup-reflection gates (per bank) |
| `REFLECT_FACT_EXTRACTION` / `REFLECT_MAX_FACTS` | `auto` / `15` | Fact extraction switch and cap |
| `REFLECT_INTERVAL_HOURS` | `0` | Periodic reflection interval; 0 = off |
| `REFLECT_BATCH_LIMIT` | `30` | Conversation rows processed per reflection run |
| `CONSOLIDATE_MIN_MEMORIES` / `_SIMILARITY` | `15` / `0.88` | Consolidation trigger count and candidate threshold (per bank) |
| `CONSOLIDATE_MIN_INTERVAL_HOURS` / `_MAX_PAIRS` | `6` / `50` | Minimum interval and candidate-pair cap |
| `CONSOLIDATE_DECAY_STEEPNESS` / `_MIDPOINT_DAYS` | `0.04` / `90` | Sigmoid decay shape |
| `CONSOLIDATE_PROMOTE_REF_COUNT` | `2` | Reference count that triggers promotion |
| `REFLECT_PROMPT_FILE` / `CONSOLIDATE_PROMPT_FILE` | — | Prompt override paths |

**Service and exposure**

| Variable | Default | Description |
|---|---|---|
| `MCP_TOOLS` | `agent` | Tool profile: `agent` / `harness` / `admin` / `all` / comma list |
| `MCP_SERVER_NAME` | `castalia` | Service name reported at handshake |
| `HEALTH_PORT` | `0` | When >0, serves liveness at `127.0.0.1:<port>/health` |
| `CASTALIA_BACKGROUND_TASKS` | on | `0` disables all background tasks (tests / one-shot scripts) |
| `CASTALIA_DEBUG` | off | `1` (or `DEBUG` containing castalia) prints a `[debug]` line for swallowed degradation errors (migration DDL, cache write failures, missing vector tables, …) |

---

## Tools (32, in profiles)

`MCP_TOOLS` decides what gets registered: `agent` by default (7 read-only), `harness` (12 write and pipeline), `admin` (13 management), `all` for everything, or an explicit list of tool names.

| Profile | Tools | Purpose |
|---|---|---|
| **agent** (7) | `memory_search` `memory_get` `memory_recent` `memory_index` `fact_search` `memory_graph` `event_search` | Read-only recall for the LLM |
| **harness** (12) | `memory_save` `memory_update` `memory_delete` `memory_log` `auto_process` `conversation_save` `digest_run` `events_ingest` `instruction_save` `reflect_auto` `reflect_deep` `reflect_batch_embed` | Writes and pipeline, called by the harness / system |
| **admin** (13) | `memory_list` `stats_get` `recent_conversations` `daily_summary_data` `memory_context` `context_get` `project_list` `project_create` `instruction_list` `instruction_delete` `reflect_analyze` `reflect_apply` `consolidate_deep` | Management, context assembly, web console |

A few easily confused points:

- `memory_search` returns merged results with `score`; `memory_index` returns a summary index; only `memory_get` returns full text.
- `memory_context` is **a whole package ready to paste into a prompt**: three instruction layers + recent memories + task-relevant items + accumulated experience + known facts + index + session state.
- `fact_search` queries SPO triples; `event_search` queries tool execution events (command, exit code, first error line). Neither needs vectors.
- `instruction_save` scope is `global` / `user` / `project` / `rule`; `rule` only exists as a reusable block referenced by `@include` and never enters the prompt directly.
- `reflect_analyze` / `reflect_apply` is a two-step manual reflection: analyze to get an action list, confirm, then write.

---

## Web Console

```bash
cd web
npm install        # separate deps: express + better-sqlite3 + sqlite-vec
node server.mjs    # → http://127.0.0.1:3345   (WEB_PORT changes it)
```

Three pages, six route modules (`graph` / `memory` / `config` / `reflect` / `aggregate` / `lib`):

| Page | Content |
|---|---|
| `/` (memory constellation) | 3D galaxy view: projects are galaxy cores, `mem_type` are sub-galaxies, node size follows importance, edges come from relationship types in the `edges` table (strength per type) plus in-bank similarity edges (banks with ≤100 nodes, cosine ≥0.65). Hover for details, click to fly, idle auto-orbit |
| `/manage.html` (bank management) | Bank listing, memory CRUD, category moves, importance toggles, per-bank stats |
| `/aggregate.html` (memory aggregate) | Cross-directory summary: totals and fact counts, cross-bank search, bipartite software → bank graph |

- **The data scope is "all banks of the current instance"**: the star map, memory list and stats read `currentInstanceLibs()` / `libFiles()`, which are already cross-project aggregate views rather than the default bank only. The default bank path in `/api/status` is just status display.
- Front-end 3D dependencies (three + 3d-force-graph) are bundled into single files under `web/public/vendor/`, **offline-capable**, no CDN.
- Embedding / triage / reflect config edited in the console is written back to `config.json` and takes effect after the MCP service restarts.
- Overview / star map / aggregate open banks read-only and never compete with the MCP process for the write lock; only write operations in the management page open a writable connection.

---

## Federation

This repo (the core) **does not include** cross-bank federation tools: there is no `memory_search_all`, no `reflect_all`, no `fedServer`. Those belong to [Castalia-Full](https://github.com/ehwin/Castalia-Full).

The only multi-instance capability here is on the web side: the **memory aggregate** page can summarize several bank directories at once, configured via `FEDERATION_DIRS` (or `AGGREGATE_DIRS`):

```json
[
  { "name": "instance-a", "dir": "/path/to/bank-a" },
  { "name": "instance-b", "dir": "/path/to/bank-b" }
]
```

The behaviour is strictly read-only aggregation: directory scan → overview stats → cross-bank `LIKE` search → bipartite graph. The engine itself never merges implicitly; the semantics of interop are the caller's decision.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Exits immediately with `Cannot find module ... better_sqlite3.node` | npm blocked the native install script | `npm install-scripts approve better-sqlite3`, then `npm install --foreground-scripts` |
| `NODE_MODULE_VERSION` mismatch | Node was changed after install | Re-run `npm install --foreground-scripts` with the target Node |
| Zero retrieval hits | Query and writes are in different projects, or `CHAR_ID` differs | Check `CASTALIA_PROJECT` / `CHAR_ID`, or lower `SEARCH_MIN_SCORE` |
| Characters see each other's memories | `character_id` mixed inside one project | Ensure the write side sets the right `character_id`; set `CASTALIA_STRICT_CHAR=1` if needed |
| Retrieval goes empty after switching embedding models | The embedding space or dimension changed and the index was rebuilt | Expected: vectors are backfilled after restart, or run `reflect_batch_embed` |
| A freshly promoted memory is not semantically findable | Embedding service is off, or backfill failed | Set `CASTALIA_DEBUG=1` and look for `store:embedPromoted`; restarting with embeddings on backfills |
| A bank's maintenance log never appears | That bank directory has no `.sqlite` yet, so `listAllProjects()` does not see it | Write one memory first to create the bank; normally every bank logs its own line (with its name) |
| Log says `reflect-startup <project> skipped: ...` | No LLM key, or that bank's conditions are unmet | Expected; configure `REFLECT_LLM_API_KEY` |
| Log says `consolidate-startup <project> skipped: ...` | The bank has not reached the memory threshold | Expected; see `CONSOLIDATE_MIN_MEMORIES` |
| Want to know what a "silent degradation" actually did | Empty catches print nothing by default | Re-run with `CASTALIA_DEBUG=1` to get `[debug] <location> — <original error>` |
| Config changes have no effect | Env vars take precedence over `config.json` | Check whether the same-named env var is already set |
| `project-*.sqlite` reappears in the directory | An older process is still writing | Stop the old instance; new versions write to `memory/<project>/<memType>/` |
| Web page is blank | Browser lacks ESM support or the script is blocked | Use a newer browser; the page has a 3D library self-check notice |

Install-time problems (native modules, embedding service, a hanging smoke test) are covered in [INSTALL.md](INSTALL.md).

---

## Panel integration (tuning-support.json)

When the standard build ships a "panel" variant, the host (for example AIRI → Settings → Memory → Mind parameters) does not need to know the engine internals — it only reads `tuning-support.json` at the repo root:

```json
{
  "spec_version": 1, "engine": "castalia", "variant": "panel",
  "groups": { "search": [
    { "key": "WEIGHT_CONSISTENCY", "default": 0.65, "min": 0, "max": 3, "step": 0.01, "restart": true, "label": {…} },
    { "key": "WEIGHT_TIME",        "default": 0.35, … },
    { "key": "SEARCH_MIN_SCORE",   "default": 0.15, … }
  ]},
  "presets": {}
}
```

Conventions:

1. **Render only the listed keys.** The standard build has no affect state machine, no emotion/deviation weights and no injection thresholds, so `PSYCHE_*` / `WEIGHT_EMOTION` / `WEIGHT_DEVIATION` / `MEMORY_INJECT_*` are absent — the panel should hide those groups entirely.
2. **Take defaults from `default` in the manifest.** The standard build's 0.65 / 0.35 / 0.15 and the affect variant's 1.00 / 0.12 / 0.03 / 0.10 are not the same quantities and cannot share one set of defaults.
3. Keys marked `restart: true` are module-level constants; the backend process must restart for them to take effect.

Contract test: `node scripts/test_tuning_surface.mjs` (11 assertions: weights applied, floor applied, affect-side keys absent from the manifest).

## Regression scripts

There are 30 `.mjs` files under `scripts/` that are repeatable regressions. The commonly used ones:

```bash
node scripts/test_known_limits.mjs        # v1.26: exact promotion-then-delete / vector scheduling / debug switch / bank list
node scripts/regression_embed_dim.mjs     # configurable dimension / auto rebuild / text preserved
node scripts/regression_cjk_recall.mjs    # Chinese question recall
node scripts/test_lexical.mjs             # lexical channel
node scripts/test_context_pack.mjs        # context packing
node scripts/test_embed_space_safety.mjs  # switching models does not wipe the index
node scripts/test_lineage.mjs             # memory lineage
node scripts/test_events.mjs              # tool events
node scripts/test_index_summary.mjs       # memory index summaries
node scripts/test_e2e_mcp.mjs             # end-to-end MCP
node scripts/test_domains.mjs             # domain registry
node scripts/test_source_school_migration.mjs  # source-school migration
node scripts/test_memtype_move_provenance.mjs  # cross-memType moves preserve lineage
```

Also included: `smoke_test.py`, `verify_v115.mjs`, `gen_version.mjs`, `setup.py`, `keygen.js`, `_measure_index.mjs` and other utility scripts. Regressions always run **offline** (`EMBED_MODE=none` + a temporary `MEMORY_DB_DIR`), never touching live banks and never calling an LLM.

---

## Known limitations

Listed here so they are not mistaken for finished work. Design tradeoffs and implementation details are in [docs/TECHNICAL.md](docs/TECHNICAL.md) §12; the ones fixed in v1.26 are covered by `scripts/test_known_limits.mjs`.

| # | Limitation | Status |
|---|---|---|
| 1 | **Time decay is anchored on `created_at`**: `computeScore` decays by creation time, while `last_accessed_at` is written but never read — an old memory recalled repeatedly never has its decay clock refreshed | **Unchanged.** Moving the anchor to `last_accessed_at` (falling back to `created_at`) must be decided together with "does a system injection count as a recall", otherwise injection pushes cold knowledge back to the top by itself. The Anima branch already refreshes the time term by access time; this repo stays neutral |
| 2 | **Promoted items carried no vectors** (old tradeoff: background reflection must not depend on the embedding service) | **Fixed in v1.26**: after promotion returns, vectors are backfilled per item in the background, skipped when `EMBED_MODE=none`; startup backfill and `reflect_batch_embed` remain as fallbacks |
| 3 | **Maintenance only touched the default bank**: consolidation / digest / expiry cleanup / startup reflection / startup consolidation all used `PROJECT_ID` | **Fixed in v1.26**: everything iterates `listAllProjects()` with per-bank try/catch. Cost is limitation #6 |
| 4 | **Promote-then-delete wiped the whole rolling session state**: the snapshot is one row per session, deleted wholesale on success, so a round without a new snapshot lost everything | **Fixed in v1.26**: content-based claiming removes only absorbed lines; short phrases never claim long lines; a row is hard-deleted only when fully claimed |
| 5 | **Empty catches logged nothing**: defensive degradation never blocks the main path but leaves no trace when it matters | **Fixed in v1.26**: 63 sites wired to `debugCatch`; silent by default (to avoid flooding stdio), output only with `CASTALIA_DEBUG=1` |
| 6 | **Multi-bank maintenance is linear cost**: one consolidation round per bank = one LLM round (skipped when conditions fail, but startup logs grow with bank count) | **Open.** At dozens of banks this should become "only run banks with increments" rather than scanning everything |
| 7 | **Session draft rows (`session_memory`) are not semantically searchable**: they have no stable vector, and the old one is dropped whenever the text changes | **By design.** To make them searchable, the host should call retrieval explicitly rather than mixing drafts into the candidate pool |
| 8 | **The affect / character / relationship layer is not in this repo**: VAD, emotion weighting, salience ranking and anchors belong to Anima | **Division of labour.** This repo guarantees a neutral core; pushing affect tradeoffs in would contaminate both version lines |
| 9 | **Similarity is "hit ratio / rank", not evidence volume**: a two-character Chinese query yields a single bigram, so any row containing it scores coverage 1.0 ("why" recalls "said nothing"). A threshold alone cannot stop this | **Exposed as-is, not papered over.** v1.28 changed the FTS channel from "rank-based scoring (top hit 0.88)" to IDF-weighted coverage, making the three channels comparable, but ratio saturation is structural. The real arbiter is pair-level adjudication via `memory_search`'s `gate` parameter (`off` / `shadow` / `on`), default `off` |
| 10 | **`simFloor` defaults to 0**: the entry gate now acts on `similarity` (the time term alone can no longer pass a memory), but it is off by default | **Policy left to the deployer.** On 880 pairs: `0` → F1 20.2 / recall 75.6; `0.15` → F1 26.3 / recall 39.5; `0.45` → precision 100 / recall 4.7. Tightening is zero-sum and should not be decided by the engine; set `SEARCH_SIM_FLOOR=0.15` if you want it. Re-run with `scripts/eval/std_gate_eval.mjs` |
| 11 | **`dist/` is committed**: the repo contains both source and build output, so `dist/` can be several uncommitted changes ahead of `src/` | **Deliberate**, so a clone runs out of the box. Re-run `npm run build` after editing source and confirm `dist/` matches; CI can guard with `git diff --exit-code dist/` |
| 12 | **Optional domain extensions are not in this repo**: some deployments attach extra domain modules (knowledge-base retrieval, topic recall). They depend on the deployer's bank layout and prompts and are not published here | **Handled as a boundary.** This repo ships the generic engine only; without those modules the service starts normally, just without the corresponding tools and panel entries |

For affect-laden memory (whether something should be recalled, and how strongly) use [Castalia-Anima](https://github.com/ehwin/Castalia-Anima); for cross-bank retrieval and global reflection use [Castalia-Full](https://github.com/ehwin/Castalia-Full).

---

## Credits & License

An independently evolved project, informed by:

- **Claude Code** (Anthropic) — closed memory types (user / feedback / project / reference), MEMORY.md-style indexing, progressive session maintenance, consolidation sub-agents, historical snapshot warnings (reimplemented here on SQLite)
- **engram** — profile-based tool exposure and the one-command setup script shape
- **memory-os / cognitive-memory** — layered approaches to local vector storage and retrieval

Sibling repos: [Castalia-Full](https://github.com/ehwin/Castalia-Full) (bus and federation), [Castalia-Anima](https://github.com/ehwin/Castalia-Anima) (affect variant).

License: MIT, see `LICENSE`.
