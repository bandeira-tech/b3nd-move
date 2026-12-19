# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`HttpClient` takes the `fetch` it sends with.**
  `new HttpClient({ url, codec, fetch })`. The client always called the global
  `fetch`, so it could not reach a node that has no public address: a Cloudflare
  Worker's service binding, or a handler in the same process. Callers in that
  position wrote their own client. `fetch` defaults to the global one, looked up
  at each call as before. `observe` uses it too.
- **`mcpJsonOverBytes()`, an MCP codec for a bytes node and a caller that speaks
  JSON.** With the default codec an assistant reads stored bytes as
  `{"0":123,…}` and its JSON writes never become bytes. This codec encodes a
  JSON payload to its JSON bytes on `b3nd_receive` and decodes stored JSON bytes
  on `b3nd_read` (other bytes as `{ "$bytes": "<base64>" }`).
- **`ack: "settled"` on the MCP transport too** (`buildMcpServer`, `mcpHttpApi`,
  `mcpWsApi`), with `receiveActionFor(ack)` exported from `./actions/standard`.
- **`ack: "settled"` on the HTTP transport.**
  `httpApi(rig, { codec, ack:
  "settled" })` answers `receive` only once every
  connection has answered, and folds their refusals back into the per-output
  results, so `accepted: true` means stored. A rig acknowledges before it
  dispatches, and a remote caller has no operation handle to wait on; this does
  the waiting for it. The default (`"pipeline"`) is unchanged.
  `receiveSettledAction` is exported from `./actions/standard` for other
  transports and custom routes. The wait is bounded
  (`receiveSettled({ timeoutMs })`, default 30 s) and ends with the request;
  past it, an output is answered `accepted: false`, never `true`.
- **A node says what it speaks.** `httpApi` now merges a `wire` object into
  `GET /api/v1/status`:
  `{ binding: "b3nd-http/draft-0", codec: "outputs-frame" }`. `HttpBatchCodec`
  gains an optional `name`; `httpOutputsFrame()` and `httpNdjson()` set it. A
  custom codec without a name advertises the binding only, and an
  operator-supplied `statusMeta.wire` wins. Additive: existing callers that
  ignore unknown status fields are unaffected.
- **A caller's locator mistake is a `400`.** The HTTP dispatcher renders any
  thrown error carrying `code: "INVALID_URI"` as `400` instead of `500`.
  b3nd-save raises such errors for locators its grammar rejects from its next
  release. Other transports are unchanged.
- **The framing codecs are exported.** `./codecs/url-list`,
  `./codecs/bytes-list` and `./codecs/outputs-frame` are now entry points, so a
  node or client built outside this package can frame the wire without
  transcribing them.
- **The HTTP binding written down** (`docs/http-binding.md`) with a
  dependency-free client, a black-box conformance runner and a move command
  under `conformance/` (not published). The client also reads a node's
  `status().resources` patterns (`matches`, `serves`). `deno task test` now runs
  the kit's own tests, and `deno task conformance <address>` runs the runner.

### Fixed

- **`HttpClient`'s `timeout` covers the whole request.** The timer stopped when
  the response head arrived. An answer that started and then stalled was read
  for as long as the other side kept the connection open: with `timeout: 40`, a
  `read` whose body stopped after two bytes was still waiting 1,500 ms later.
  The deadline now runs until the answer has been read, for `receive`, `read`
  and `status`, and holds when the `fetch` in use ignores its signal. Running
  out of time is a `TimeoutError` as before; `receive` reports it on each output
  and `status` as `unhealthy`. A request that takes longer than `timeout` to
  deliver its body used to complete and now times out: raise `timeout` for
  those. `observe` is unchanged and ends on the caller's signal.

## [0.21.0] — 2026-07-31

### Added

- **`./ws/client` in the npm slice.** `WebSocketClient` is now an npm entry
  point alongside the HTTP and gRPC clients (it uses the `WebSocket` global, so
  it belongs in the universal slice). JSR consumers already had it.

### Fixed

- **An absent payload round-trips as the `null` miss sentinel, on every
  transport.** `JSON.stringify` returns `undefined` — not a string — for
  `undefined`, functions, and symbols, and `TextEncoder.encode(undefined)` falls
  back to its `""` default. So a slot whose payload a node doesn't hold encoded
  to _zero_ payload bytes, and `decodeOutputsFrame` then ran `JSON.parse("")`
  and threw `Invalid JSON in fallback payload` — the encoder produced frames its
  own decoder rejected, turning every read miss into a transport error for the
  caller. Both halves now agree on `null`: `encodeOutputsFrame` normalizes an
  unrepresentable payload, and a zero-length JSON-fallback slot decodes back to
  `null`, so a reader picks the fix up by upgrading alone — no coordinated
  redeploy of the writing side. An empty _raw-bytes_ payload is flag `1` and is
  untouched; it still round-trips as a zero-length `Uint8Array`.
- **gRPC and MCP agree with HTTP about a miss.** `grpc/proto/convert.ts` decoded
  a zero-length non-binary payload as `undefined`, and the MCP codecs dropped an
  unrepresentable payload entirely (`mcpTextJsonStringify` omitted the `payload`
  key; `mcpResourcePerSlot` left the required `text` field `undefined`). The
  same read miss therefore surfaced as a different value per transport. All
  codecs now normalize to `null` on encode and read an absent slot as `null` on
  decode. The shared conformance suites gained a `/__absent__/` case — the stub
  PIN answers it with `undefined` — so the four move transports and all three
  MCP surfaces are pinned to one sentinel.

### Changed

- **Services accept any PIN.** `httpApi`, `wsApi`, `grpcHttpApi`,
  `buildMcpServer`, `mcpHttpApi`, `mcpWsApi`, the content facets, and the shared
  `Action`/dispatch types now take `ProtocolInterfaceNode` instead of the
  concrete `Rig` class. Transports only ever call the PIN surface (`status` /
  `receive` / `read` / `observe`), and `Rig` has private fields, so the class
  type rejected structurally-valid nodes (dynamically loaded rigs, wrappers,
  test doubles) and forced `as any` casts in consumers like b3nd-cli. The
  parameter is named `pin` accordingly. Non-breaking: every `Rig` satisfies the
  PIN.
- **`@bandeira-tech/b3nd-core` pin bumped to `^0.26.0`** (was `^0.25.0`), per
  the release rule in the README.

## [0.20.0] — 2026-07-01

### Added

- **`codecs/scheduler`** — `Scheduler` type relocated from `actions/scheduler`
  to `codecs/scheduler` (the new home reflects ownership — schedulers govern
  codec-level materialize fan-out).
- **`codecs/http`** — `httpOutputsFrame()` (today's baked behavior) +
  `httpNdjson()` (streaming-friendly NDJSON). Both accept a `scheduler` option.
- **`codecs/ws`** — `wsJsonEnvelope()` (today's baked behavior, lossy
  `{"0":n,…}` byte encoding per WS README) + `wsJsonEnvelopeBase64()`
  (byte-faithful, resolves PR #50 M1).
- **`codecs/grpc`** — `grpcProto()` (today's baked behavior; resolves PR #50 M3
  stream-encoding stealth bug).
- **`codecs/mcp`** — `mcpTextJsonStringify()` (today's baked behavior) +
  `mcpResourcePerSlot()` (byte-faithful idiomatic MCP resource content).
- **`codecs/materialize`** — shared
  `materializeStreams(outputs, scheduler,
  signal)` helper used by every
  materializing codec.
- **`codecs/base64`** — shared `base64FromBytes` / `bytesFromBase64` helpers
  (Latin-1 idiom).
- **Wire-aware codec interfaces** per transport: `HttpBatchCodec`
  (`src/http/codec.ts`), `WsBatchCodec` (`src/ws/codec.ts`), `GrpcBatchCodec`
  (`src/grpc/http/codec.ts`), `McpBatchCodec` (`src/mcp/codec.ts`).
- **`@bandeira-tech/b3nd-move/cors`** —
  `withCors(handler, { origin, methods?,
  headers?, maxAge? })` wraps any fetch
  handler with CORS headers + `OPTIONS` preflight. CORS is upstream of the API,
  so it composes around the service rather than living inside it:
  `withCors(httpApi(rig, { codec }), { origin:
  "https://app.example.com" })`.
  Credentialed flows or anything beyond these knobs stay in the operator's own
  wrapper.

### Changed (BREAKING)

- **`httpApi(rig, { codec })`** — `codec: HttpBatchCodec` is now a required
  option. No default. Migration: add `{ codec: httpOutputsFrame() }` (one import
  from `@bandeira-tech/b3nd-move/codecs/http`).
- **`new HttpClient({ url, codec })`** — `codec: HttpBatchCodec` is now a
  required field. Migration: same as above.
- **`wsApi(rig, { codec })`** — `codec: WsBatchCodec` is now a required option.
  Migration: add `{ codec: wsJsonEnvelope() }` (from
  `@bandeira-tech/b3nd-move/codecs/ws`).
- **`new WebSocketClient({ url, codec, ... })`** — `codec: WsBatchCodec` is now
  a required field.
- **`grpcHttpApi(rig, { codec })`** — `codec: GrpcBatchCodec` is now a required
  option. Migration: add `{ codec: grpcProto() }` (from
  `@bandeira-tech/b3nd-move/codecs/grpc`).
- **`new GrpcHttpClient({ url, codec, binary })`** — `codec: GrpcBatchCodec` is
  now a required field.
- **`buildMcpServer(rig, { codec, ... })`** — `codec: McpBatchCodec` is now a
  required option. Migration: add `{ codec: mcpTextJsonStringify() }` (from
  `@bandeira-tech/b3nd-move/codecs/mcp`).
- **`readAction`** is now a passthrough: `(rig, [urls]) => rig.read(urls)`.
  Stream materialization has moved into each transport's codec where it belongs.
- **`makeReadAction(scheduler)` REMOVED.** Consumers that used it for fan-out
  control should inject the scheduler into a materializing codec instead — e.g.,
  `httpOutputsFrame({ scheduler })`, `wsJsonEnvelope({ scheduler })`.
- **`@bandeira-tech/b3nd-move/actions/scheduler` REMOVED** (import path). The
  `Scheduler` type is now at `@bandeira-tech/b3nd-move/codecs/scheduler`.
- **`actions/ndjson.ts` → `codecs/ndjson.ts`** (internal relocation; no
  public-API change since the helper was never exported in the JSR map).

### Fixed

- **PR #50 M1**: WS bytes can now round-trip byte-faithfully via
  `wsJsonEnvelopeBase64` codec. The default `wsJsonEnvelope` retains today's
  lossy `{"0":n,…}` shape, documented in `src/ws/README.md`.
- **PR #50 M2**: Custom `http-get-content` `payloadResponseMap` hosts can stream
  payloads through their response body again — the action layer no longer
  materializes, so single-URI streaming is restored.
- **PR #50 M3**: gRPC stealth `JSON.stringify(stream) === "{}"` bug is fixed —
  `grpcProto` materializes streams before `outputToProto` ever sees them.
- **Issue #4** (WS unary frame cancel): unchanged from prior fix; new test
  coverage added at `src/ws/service.test.ts` (replacing the deleted
  per-transport read test infrastructure).

### Removed

- `src/http/read.test.ts`, `src/ws/read.test.ts`, `src/grpc/http/read.test.ts`,
  `src/mcp/read.test.ts` — per-transport ad-hoc tests PR #50 added. Coverage
  moved to:
  - `moveSuite` (read-stream round-trip case via `tests/rigs/stub.ts`'s
    `/__stream__/` sentinel)
  - `mcpSpec` (b3nd_read concrete-content case)
  - Per-codec unit tests in `src/codecs/<wire>/*.test.ts`
  - `src/ws/service.test.ts` (new — WS service-layer inFlight cancel
    bookkeeping)
  - `src/grpc/http/service.test.ts` (new — mid-stream AbortSignal cancel test)
- `src/actions/standard.edge.test.ts` — its assertions targeted the action-layer
  materialize; equivalent coverage is in each materializing codec's unit tests.
- `makeReadAction` factory — see Changed above.

### Architectural notes

- This release follows the design at
  `docs/superpowers/specs/2026-06-30-operator-declared-codecs-design.md`.
- The framework no longer ships defaults at the b3nd-move boundary. The operator
  declares the codec; the app developer declares the matching codec on the
  client side; if they don't match, the app doesn't work (same as any wire
  mismatch).
- b3nd ships no negotiation protocol — codecs may implement wire-native
  negotiation (e.g., HTTP Accept dispatch) using primitives in
  `src/http-get-content/payload-response-map.ts` as the pattern.

## Prior history

For changes before this release, see git log on the `main` branch.
