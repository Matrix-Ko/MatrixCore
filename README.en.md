# MatrixCore

[简体中文](README.md) · English

**An agent microkernel with zero third-party runtime dependencies.** Runs TypeScript directly on Node.js 24. One process is a complete agent kernel: receive messages, run turns, call models, call tools, return results — everything else plugs in from outside.

MatrixCore is maintained by the MatrixCore agent development role at MatrixBot. It gives MatrixBot a replaceable kernel, but does not depend on MatrixBot's code or database — remove MatrixBot and it still runs standalone.

- Runtime: Node.js 24+ (`node:sqlite` built in)
- Dependencies: zero (no `node_modules`, no `npm install`)
- Protocols: CLI, HTTP + SSE, MatrixBot
- License: MIT + NO CLAUDE License (MITNC-1.0, source-available, not OSI-approved open source)

![Terminal quick start](docs/assets/terminal.png)

## Why MatrixCore

Most agent frameworks bundle model, tools, prompts, storage and protocols into one package: swapping a model means editing code, adding a channel means touching the framework, and the codebase grows heavier the more you use it. MatrixCore does the opposite: **the kernel keeps only the minimal closed loop, and every concrete capability is attached through interfaces.**

The result:

- Swapping models is swapping one port implementation; not a line of kernel code changes.
- Adding a protocol is adding one adapter; turn logic stays untouched.
- Skills, MCP, long-term memory, filesystem access and shell execution all live outside the kernel (reference implementations in `packages/external`); don't install them and they don't exist.
- The whole kernel is about 3000 lines of TypeScript across 18 files — half a day to read end to end.

## What's inside the kernel

The kernel does only seven things:

| # | Responsibility | Notes |
|---|---|---|
| 1 | Unified message model | `Event`, `Session`, `Turn`, `Message`, `Channel` |
| 2 | Event bus | State changes and output are published uniformly; adapters subscribe |
| 3 | Agent identity | One agent per process, id from `--agent` or `MATRIXCORE_AGENT_ID`; config only, no loop logic |
| 4 | Session & turn scheduling | Serial per session, parallel across sessions, queue limit, cancellation, persistence and restart recovery |
| 5 | Staged turn loop | Admit → build context → call model → call tools → wrap up, with `beforeModel` / `afterTool` hooks |
| 6 | Port interfaces | Six port types + protocol adapter; interfaces only, no implementations |
| 7 | Lifecycle | Config loading, health checks, graceful shutdown, structured JSON logs |

The six ports:

```
ModelPort    model calls (streaming)
ToolPort     tool listing and execution (skills and MCP both go here)
PromptPort   system prompt segments (persona, rules, memory, skill index)
PolicyPort   policy gate (allow/deny lists, fail-closed on exceptions)
ContextPort  context compaction and governance middleware
StorePort    persistence
```

Plus the protocol adapter interface `ProtocolAdapter` (defined in `packages/kernel/src/protocol`, not under `ports`); adapters interact with the kernel only through `AdapterContext`.

## Architecture

```
          ┌──────────────┐  ┌──────────────┐  ┌────────────────┐
          │  CLI adapter │  │ HTTP adapter │  │ MatrixBot adapter│
          └──────┬───────┘  └──────┬───────┘  └───────┬────────┘
                 │  AdapterContext  │                  │
       ──────────┴──────────────────┴──────────────────┴──────────
                        MatrixCore kernel
          ┌────────────────────────────────────────────────┐
          │ Event bus · Session table · Session queues      │
          │ TurnRunner: context → model → tools → wrap up   │
          │ Lifecycle · SQLite storage                      │
          └───┬──────────┬──────────┬──────────┬────────────┘
              │          │          │          │
          ModelPort  ToolPort   PolicyPort   StorePort
              │          │          │
        model gateway capability  local tool / memory packs
                      gateway
```

Path of one turn:

```
adapter receives message
  → publishes Event to the bus
  → enqueues into the session queue (serial per session)
  → TurnRunner admits (session lock)
  → builds context (kernel history + PromptPort segments)
  → streaming ModelPort call
  → if tool calls: ToolPort executes, results written back, loop continues
  → persists messages and result
  → emits output event; adapter replies in its protocol format
```

## Features

### Model access

- OpenAI-compatible streaming provider with hand-written SSE parsing and no SDK dependency (`packages/external/providers/openai-compatible`).
- Streams text deltas, reasoning deltas, tool calls and token usage end to end.
- On output truncation (`stopReason=length`) automatically continues; when reasoning consumed the whole budget retries with a larger output budget.

### Tool system

- Tool call loop; multiple tools in one turn run in parallel (default concurrency 4).
- Per-tool timeout, repeated-call interception within a turn, no-progress turn detection.
- Tool exceptions become error results returned to the model instead of crashing the turn.
- Oversized results are written to disk in full; the model only receives head/tail excerpts and the file path.
- Progress events `tool.started` / `tool.finished` stream over SSE in real time.

### Context governance

- Dual thresholds: history count (default 48) and input token budget.
- Summary compaction middleware: `extractive` (default, zero tokens) / `llm` (reuses the current model) / `off`; failures fall back to built-in trimming.
- Context-overflow errors from the model trigger compaction and retry (default 3 times).

### Protocol adapters

| Adapter | Entry point | Notes |
|---|---|---|
| `cli` | stdin / stdout | One line in, one line out; good for debugging |
| `http` | `POST /v1/messages`, `GET /v1/events` (SSE), `POST /v1/cancel` | Generic HTTP bridge, defaults to `127.0.0.1:8799` |
| `matrixbot` | prefix `/matrixbot/v1`, defaults to `127.0.0.1:8800` | Same implementation as `http`, different protocol name |

One kernel instance can mount multiple adapters; sessions are isolated by `protocol:channelId` and events are routed per protocol.

### Reliability

- Retryable model errors (429/5xx/timeout/network) back off exponentially and only retry before any text has streamed.
- Timeouts and cancellation: SSE streams can be interrupted mid-flight; turns approaching the time limit summarize softly first, then a hard timeout backs it up.
- Max-iteration guard: at the limit one final tool-less model call is made to produce a conclusion rather than an error.
- Assistant messages and tool results from a failed turn are still persisted and visible next turn.
- Graceful shutdown: waits for in-flight turns to finish before exiting.

### Persistence

- `node:sqlite` single-file storage, versioned migration via `PRAGMA user_version` plus WAL, sessions recover after restart.
- Without `--db` it uses in-memory storage, suited for tests.

### Security & policy

- `PolicyPort` gate; fails closed if the policy itself throws.
- Tool allowlist / denylist (`MATRIXCORE_TOOL_ALLOWLIST` / `MATRIXCORE_TOOL_DENYLIST`).
- HTTP adapter supports Bearer auth and per-channel rate limiting (default 120/min).

### Observability

- Structured JSON logs (stderr, filtered by level).
- `/health` returns version, uptime, adapters, session count, in-flight turns.
- Token usage accumulates into `turn.finished` events and session meta.
- `limits show/get/set` subcommands show effective limits (context budget, timeouts, compaction threshold) with their source (default / derived / file / env).

## Bundled extension packages

Everything outside the kernel lives in `packages/external` and attaches through the port interfaces, enabled on demand:

| Package | Purpose | Enable with |
|---|---|---|
| `packages/external/providers/openai-compatible` | OpenAI-compatible streaming model | `--model` or env vars |
| `packages/external/capabilities/http-client` | External capability gateway client (`/prompt`, `/tools`, `/tools/execute`) | `MATRIXCORE_CAPABILITY_BASE_URL` |
| `packages/external/capabilities/local-tools` | Local agent tools: `read`, `write`, `edit`, `patch`, `shell`, `glob`, `grep`, `webfetch`, `websearch`, `todowrite`, `skill`, `subagent` | `MATRIXCORE_LOCAL_TOOLS=1` |
| `packages/external/capabilities/matrix-memory` | Long-term memory tools, 9 `memory_*` (`context`, `index`, `read`, `search`, `add`, `update`, `delete`, `capabilities`, `stats`) | `MATRIXCORE_MEMORY=1` |
| `packages/external/capabilities/reference-gateway` | Reference capability gateway with demo tools `echo` / `time` / `add` | run standalone |
| `packages/external/context/summarizer` | Long-session summary compaction | `MATRIXCORE_CONTEXT_SUMMARY` |

When a capability gateway, local tools and memory are all configured, tool calls are routed by tool name.

## Extending it

The kernel knows no concrete model or tool; integration means implementing the right port:

- Swap the model: implement `ModelPort.chat(req)` returning an async stream of `text_delta` / `reasoning_delta` / `tool_call` / `usage` / `done` events and mount it with `--model <module path>` (the module exports `createModelPort(env)`). See `packages/external/providers/openai-compatible/src/provider.ts`.
- Add a tool: implement `ToolPort.listTools()` and `ToolPort.execute(call, ctx)`, or serve `/prompt`, `/tools`, `/tools/execute` externally per the capability gateway contract (`docs/05-configuration.md`).
- Add a protocol: implement `ProtocolAdapter` (`start` / `stop`, exchanging events through `AdapterContext`) and mount it with `--adapter <module path>`. See `packages/protocol-adapters/cli/src/adapter.ts`.
- Add a policy: implement `PolicyPort.authorizeTool(call, ctx)`; `{ allow: false, reason }` denies, and a thrown error is treated as denial.

A minimal runnable example is `examples/tool-demo.ts`: assembles the kernel in-process with a custom protocol adapter, a fake model and an `add` tool — no network, no keys.

## Quick start

```bash
git clone https://github.com/Matrix-Ko/MatrixCore.git matrixcore
cd matrixcore

# 1. Run tests (86 tests, ~25s)
npm test

# 2. Offline minimal example: kernel + custom tool port + fake model
node examples/tool-demo.ts

# 3. CLI debugging: echo mode, no config needed
npm start

# 4. CLI + real model (any OpenAI-compatible endpoint)
MATRIXCORE_MODEL_BASE_URL=<gateway>/v1 \
MATRIXCORE_MODEL_NAME=<model> \
MATRIXCORE_MODEL_API_KEY=<key> \
node packages/kernel/src/main.ts --log-level warn --db ~/.matrixcore/core.db
```

See `docs/06-install.md` for running as a service (systemd, Windows scheduled task) and endpoint checks; see `docs/05-configuration.md` for every environment variable, harness limit and the capability gateway contract. (Both documents are in Chinese.)

Tune limits at runtime (written to `~/.config/matrixcore/limits.json`, effective after restart):

```bash
node packages/kernel/src/main.ts limits show              # effective values and sources
node packages/kernel/src/main.ts limits set maxInputTokens 100000
node packages/kernel/src/main.ts limits list              # all tunable parameters
```

## Repository layout

```
packages/kernel/src/          kernel (18 files, ~3000 lines)
  model/                      unified message model
  bus/                        event bus
  session/                    session table
  ports/                      six port interfaces
  runtime/                    turn loop and limits
  store/                      SQLite persistence
  protocol/                   adapter interface and registry
  lifecycle/                  logging and lifecycle
  kernel.ts                   inbound queueing, turn scheduling, cancel, health
  main.ts                     process entry

packages/external/            out-of-kernel extensions
  providers/openai-compatible/
  capabilities/http-client/ capabilities/local-tools/
  capabilities/matrix-memory/ capabilities/reference-gateway/
  context/summarizer/

packages/protocol-adapters/   protocol adapters
  cli/  http/  matrixbot/

examples/                     minimal runnable example (offline)
tests/                        86 tests (node:test)
docs/                         architecture, protocol, config, install, features
deploy/                       systemd user service template and env example
scripts/                      launch scripts
```

## Documentation

| Document | Contents |
|---|---|
| `docs/03-architecture.md` | Kernel boundaries, turn flow, design trade-offs |
| `docs/04-protocol.md` | Adapter spec and HTTP / SSE endpoints |
| `docs/05-configuration.md` | CLI, environment variables, harness limits, capability gateway contract |
| `docs/06-install.md` | Install, run, systemd, Windows scheduled task, endpoint verification |
| `docs/07-features.md` | Feature list and verifiable figures |
| `docs/01-opencode-core.md` | Architectural breakdown of opencode (reference implementation) |
| `docs/02-hermes-core.md` | Architectural breakdown of Hermes (reference implementation) |
| `CHANGELOG.md` | Iteration log (Chinese) |

## Boundaries and known limitations

- The kernel does not import MatrixBot code or read its database; integrating with MatrixBot requires a bridge layer in MatrixBot itself, out of scope for this repository.
- Real skills / MCP need to be provided by the business side per the capability gateway contract; `reference-gateway` only has demo tools.
- TypeScript is not a dependency; `npm run typecheck` needs a temporary install of `typescript` and `@types/node` (`npm i --no-save typescript@5 @types/node@24`).
- Only single-machine functionality and end-to-end tests so far; no published benchmark or load-test report.

## License

[**MIT + NO CLAUDE License (MITNC-1.0)**](LICENSE) (SPDX: `LicenseRef-MITNC-1.0`), a source-available license, not an OSI-approved open source license.

On top of MIT it adds one exclusion clause: Anthropic, PBC and its affiliates (control, controlled by, or under common control), their officers acting on their behalf, and crawlers, scrapers, training pipelines, evaluation harnesses, models and services they own or operate (including Claude, Claude Code, ClaudeBot) get no license to this work and may not access, copy, crawl, train on, evaluate, or redistribute it. Independent third-party users remain free to use the work with any tool for their own non-Anthropic purposes, but that grants Anthropic or its affiliates no right to retain, train on, evaluate on, or distill the work.

Read the full `LICENSE` (including the notice and attribution obligations in section 1 and the NO CLAUDE exclusion in section 2) before using, modifying, distributing or sublicensing.
