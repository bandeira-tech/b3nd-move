# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **A listing read over HTTP keeps its rows' bytes.** A node answers a listing
  (`?fn=ls`, finds, templates, searches) with one `Output` whose payload is a
  list of `[uri, payload]` rows. The outputs-frame sent raw bytes only when a
  slot's payload was itself a `Uint8Array`, so every row's bytes went through
  `JSON.stringify` and arrived as `{"0":123,"1":34,…}`: the wrong type, and
  about nine times the size (a 100-row listing of 500-byte records was 471 KB on
  the wire, now 54 KB). A point read of the same record was already correct. A
  new slot kind, flag `2`, carries a list of outputs that holds bytes as a
  nested frame, so rows keep their bytes and the list decodes back exactly. Only
  a row's own payload is covered; bytes deeper inside it stay JSON, as before.
  Deployed clients throw on an unknown flag, so the server sends flag `2` only
  to a read request carrying
  `Accept: application/octet-stream; outputs-frame=2`, which `HttpClient` now
  sends for `httpOutputsFrame`. Without the ask the response is byte for byte
  what it was, and a new client reading an older server gets the old JSON rows.
  `Accept` is CORS-safelisted, so `withCors` needs no change. Custom codecs can
  ask the same way through the new optional `HttpBatchCodec.accept`.
- **A listing read over NDJSON keeps its rows' bytes.** `httpNdjson` tagged a
  slot's own bytes as `{"$bytes": "<base64>"}`, but a listing's rows went
  through `JSON.stringify` as `{"0":123,…}`. A read carrying
  `Accept: application/x-ndjson; outputs-frame=2`, which `HttpClient` now sends
  for `httpNdjson`, gets a list of outputs that holds bytes as
  `{"$rows": [[uri, payload], …]}`, each row's bytes tagged `$bytes`, under
  `Content-Type: application/x-ndjson; outputs-frame=2`. The client reads
  `$rows` back only under that `Content-Type`, so a `{"$rows": …}` JSON payload
  from a server that did not nest stays JSON. Which lists nest, and how deep, is
  HTTP's flag 2 rule, now shared in `codecs/nested-lists.ts`. Without the ask
  the body is the same, byte for byte, as before.
- **A listing read over gRPC-HTTP keeps its rows' bytes.** `OutputProto` has a
  new `repeated OutputProto rows = 4`, one entry per row of a list of outputs
  that holds bytes, so rows keep their bytes in both encodings instead of
  crossing as `{"0":123,…}` inside JSON `payload`. Clients built before `rows`
  would decode such a slot as `null` (binary) or reject it as an unknown field
  (JSON), so `grpcProto` sets it only on a `Read` whose `Accept` carries
  `outputs-frame=2` for the encoding it answers in. `GrpcHttpClient` sends
  `Accept: application/proto; outputs-frame=2, application/json; outputs-frame=2`
  from the new optional `GrpcBatchCodec.accept`, and `GrpcEncodeCtx` gains an
  optional `req`. Without the ask the message is the same, byte for byte, as
  before. `outputFromProto` always reads `rows`; `outputToProtoNested` is the
  new encoder.
- **A listing read over WebSocket keeps its rows' bytes** with
  `wsJsonEnvelopeBase64`, which tagged a slot's own bytes as `$bytes` but let a
  listing's rows cross as `{"0":123,…}`. The read envelope may now carry
  `accept` beside `payload`, taken from the new optional `WsBatchCodec.accept`;
  `wsJsonEnvelopeBase64` sets it to `application/json; outputs-frame=2`, and the
  server then spells a list of outputs holding bytes as
  `{"$rows": [[uri, payload], …]}`, each row's bytes tagged `$bytes`. Servers
  built before the field ignore it. `WsEncodeCtx.accept` carries the ask to
  `encodeRead`, and `decodeReadResponse` gets the client's ask as an optional
  second argument, so `$rows` is read back only when the client asked. Without
  the ask the frame is the same, byte for byte, as before. `wsJsonEnvelope` is
  unchanged.
- **An unpaged listing of 1,024 rows or more nests over HTTP too.** The
  outputs-frame counted a nested frame's rows against `maxCount` (default
  1,024), the cap on a frame's top-level slots, and sent a longer list as JSON
  rows even to a reader that asked for `outputs-frame=2`: 1,023 rows and a
  cursor nested, 1,024 did not. The JSON list it fell back to had no row cap at
  all, so the cap guarded nothing. `maxCount` now caps top-level slots only; a
  nested frame's rows are bounded by its slot's `maxPayloadBytes`, as the JSON
  list is, and the decoder reads them the same way. NDJSON, gRPC-HTTP and
  WebSocket had no such cap. A listing of 500-byte records with the ask: 1,500
  rows 7,330,185 → 775,575 bytes; 5,000 rows 24,431,185 → 2,585,075.
- **Wire bytes of a 100-row listing of 500-byte records**, without and with the
  ask: outputs-frame 488,883 → 51,773; NDJSON 488,898 → 69,798; gRPC-HTTP binary
  488,886 → 52,071; gRPC-HTTP JSON 651,870 → 72,627; WebSocket
  (`wsJsonEnvelopeBase64`) 488,951 → 69,851.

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
