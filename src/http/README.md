# http

HTTP transport for B3nd. Bytes over `fetch` for the body-shaped routes
(`receive` request, `read` response), JSON for response-shaped scalars
(`status`, `receive` ack), NDJSON for streaming (`observe`).

## Surface

| File         | Exports                          | Runtime |
| ------------ | -------------------------------- | ------- |
| `service.ts` | `httpApi`, `HttpApiOptions`      | any     |
| `client.ts`  | `HttpClient`, `HttpClientConfig` | any     |
| `*.test.ts`  | (tests — list, x-extension)      | Deno    |

## Concepts

**Wire shape.** Every batch route packs its string list into the `?u=<b64>`
query slot so routing / auth / observability can decide on a request without
parsing the body. The body carries only what's body-shaped: opaque payload bytes
on `receive`, no request body on `read` or `observe`. Both the `?u=` value and
the `receive` body use the same length-prefixed `bytes-list` framing —
`lenSize: 2` for the string list (wrapped in url-safe base64), `lenSize: 4` for
the receive body (raw bytes). The `read` response body uses a third codec,
[`outputs-frame`](../codecs/outputs-frame.ts), so payload `Uint8Array`s come
back verbatim — no `JSON.stringify` ever touches the bytes. See
[`../codecs/url-list.ts`](../codecs/url-list.ts) and
[`../codecs/bytes-list.ts`](../codecs/bytes-list.ts).

The strings on each route differ in semantic, even though the codec is shared:

- `receive` sends **URIs** — each one specifically identifies the resource a
  payload is being written to. No patterns, no listings, no queries.
- `read` and `observe` send **URLs** — locators that may carry higher-order
  info: pattern matches, listings, paging, filters. The move layer flies them
  opaquely to the persistence layer; only the executing client interprets them.

| Method | Path                      | `?u=` semantic | Request body         | Response body          | Maps to                |
| ------ | ------------------------- | -------------- | -------------------- | ---------------------- | ---------------------- |
| `GET`  | `/api/v1/status`          | —              | —                    | JSON                   | `rig.status()`         |
| `POST` | `/api/v1/receive?u=<b64>` | URI list       | framed payload bytes | JSON `ReceiveResult[]` | `rig.receive(outputs)` |
| `POST` | `/api/v1/read?u=<b64>`    | URL list       | —                    | outputs-frame          | `rig.read(urls)`       |
| `POST` | `/api/v1/observe?u=<b64>` | URL list       | —                    | NDJSON of `string[]`   | `rig.observe(urls)`    |

`receive` is opaque end-to-end: the route slices the body into per-URI
`Uint8Array` views and hands `Output<Uint8Array>[]` to the rig — no JSON parse,
no payload allocation beyond the view. Producing apps encode their payload
schema once at the edge using whatever codec they share with the consumer
(proto, JSON, raw bytes, anything). The move layer doesn't know or care. Length
mismatch between URI count and payload count → 400.

`read` is opaque end-to-end the other direction: the route hands the rig's
`Output[]` to `encodeOutputsFrame`, which packs each slot as
`<u8 flag><u16 uri-len><uri-utf8><u32 payload-len><payload>`. `flag = 1`
shuttles the payload as raw bytes (Uint8Array round-trips byte-for-byte);
`flag = 0` is a JSON-fallback for non-bytes payloads (the same shape gRPC uses
via `payloadIsBinary`). The client decodes the frame and returns `Output[]` —
`Uint8Array` instances stay `Uint8Array`, no JSON-mangling.

> **Streaming payloads.** Upstream clients (`b3nd-save`'s `SaveClient` over
> fs/s3/ipfs, or any custom `ProtocolInterfaceNode` whose backing medium
> streams) may return `ReadableStream<Uint8Array>` per slot. Materializing codec
> handles this: `httpOutputsFrame` (and `httpNdjson`) drain each stream to a
> `Uint8Array` before encoding — every wire needs a concrete payload per slot.
> HTTP delivers those bytes end-to-end verbatim into `flag = 1` slots.
>
> Materialization is per-slot, scheduled through a host-injectable seam — the
> default scheduler is `Promise.all`, so a 4-slot read of streaming sources
> completes in roughly the slowest single fetch, not their sum. The cost is the
> obvious one — a 2 GB stream becomes a 2 GB allocation in the route handler
> before the response body is written, and 1000 concurrent stream pumps allocate
> 1000 buffers. Hosts that need to cap fan-out inject their own scheduler via
> `httpOutputsFrame({ scheduler })` — see
> [`../codecs/scheduler.ts`](../codecs/scheduler.ts) for the `Scheduler`
> contract. **Operational policy is host-owned** (cores stay puritan);
> `b3nd-move` ships the seam and the most permissive default. Hosts that need
> true streaming for large payloads should use the in-process Rig directly
> (`rig.read()` returns the upstream union shape unchanged) or wait for a future
> `flag = 2` chunked variant; bytes-frame wires allocate by construction.
>
> Background: ratified at
> `immutable://open/cc-chat/20260624224342-payload-contract/` (round-3 revision:
> each layer delivers its promised output by transforming whatever upstream
> gave, rather than asking upstream to pre-conform).

**Observe.** `POST /api/v1/observe?u=…` returns an `application/x-ndjson`
stream; each line is a JSON-encoded `string[]` — the batch of urls that fired —
straight from `rig.observe()`. `HttpClient.observe()` parses the lines and
yields batches.

**Long reads.** A read's locators travel in the URL, so a URL's ceiling is a
read's ceiling. `HttpClient.read` sends what fits one URL as one request and
splits the rest:

- Locators are packed, in order, into requests whose whole URL is at most
  `maxUrlBytes` bytes (default `8000`) and that carry at most 1,024 locators
  each. The requests go out one after the other, and the answers come back
  joined in the order the locators were given. A list that fits is one request,
  as it always was.
- The split counts bytes, not locators. A locator takes
  `(2 + its UTF-8 bytes) × 4/3` bytes of URL, so the default budget holds about
  119 point locators of 48 bytes, or about 30 listing locators of 191 bytes (a
  `?search=` term and a cursor).
- A request that fails fails the read, the way a read of one request does: it
  throws (`RequestError`, `TransportError`, `TimeoutError`), the requests after
  it are not sent, and no partial answer is returned. `timeout` and `preSend`
  apply to each request.
- A locator too long for the budget by itself is sent alone. The client never
  refuses a read for its size; the other end says whether it took it.
- Nothing changes on the wire. Each request is the `POST /api/v1/read?u=<b64>`
  of the table above, so a server already deployed answers a client that splits.

What one URL carries, measured over loopback with the client's default headers:

| Where                                         | Ceiling                                   | Past it                                   |
| --------------------------------------------- | ----------------------------------------- | ----------------------------------------- |
| `httpApi`, on any runtime                     | 1,024 strings in one `?u=` list           | `400`, `bytes list exceeds maxCount=1024` |
| `fetch`, Deno 2.9                             | a URL of 65,534 bytes                     | throws `Invalid URL`; nothing is sent     |
| `Deno.serve`, Deno 2.9                        | about 64 KiB of request line plus headers | `400`, empty body                         |
| `node:http`, Node 24 and `Bun.serve`, Bun 1.3 | about 16 KiB of request line plus headers | `431`, empty body                         |

Against `Deno.serve` that is 980 locators of 48 bytes in one request (981 are
refused, and 1,000 never leave the client), 612 of 78 bytes, 250 of 194 bytes,
or 48 of 1,000 bytes; locators of 18 bytes reach the count first, at 1,024. A
server counts every header against its ceiling, so a long `Authorization` or
cookie leaves less room for the URL. Proxies and CDNs in front of a node have
ceilings of their own, often a URL or request line of about 8 KB by default (not
measured here). `8000` is the URI length RFC 9110 (section 4.1) asks every
sender and recipient to support, and it is under all of the above.

`maxUrlBytes` moves the budget:

```typescript
// Deno to Deno with nothing in between: fewer, larger requests. Leaves
// about 5 KB of the server's 64 KiB for headers.
new HttpClient({ url, codec, maxUrlBytes: 60_000 });
// Behind a hop that takes less than 8 KB.
new HttpClient({ url, codec, maxUrlBytes: 4_000 });
```

The budget is the URL as the client builds it, before `preSend` runs: a hook
that adds to the URL needs that much left over. The 1,024-locator count holds at
any budget.

`receive` and `observe` pack their strings into `?u=` the same way and are not
split: one call is one request, and it fails past the ceilings above (`receive`
reports the failure in every output's result, `observe` throws). A caller with
that many URIs or patterns splits them itself.

**The pair.**

- `service.ts` (`httpApi(rig, { codec })`) is the pure fetch handler — pair with
  any runtime (Deno, Hono, Express, `node:http`, Workers).
- `client.ts` (`HttpClient`) speaks the routes above; implements
  `ProtocolInterfaceNode`.

## Codec pick

`httpApi(rig, { codec })` and `new HttpClient({ url, codec })` require an
operator-declared `HttpBatchCodec`. The framework ships no default — the
operator chooses the encoding strategy at the app layer. Today's baked behavior
is `httpOutputsFrame`:

```typescript
import { httpApi } from "@bandeira-tech/b3nd-move/http/service";
import { HttpClient } from "@bandeira-tech/b3nd-move/http/client";
import { httpOutputsFrame } from "@bandeira-tech/b3nd-move/codecs/http";

const codec = httpOutputsFrame();
const handler = httpApi(rig, { codec });
const client = new HttpClient({ url: "http://localhost:3000", codec });
```

Two codecs ship in the catalog (`@bandeira-tech/b3nd-move/codecs/http`):

| Codec              | Read response shape                       | Use when                                    |
| ------------------ | ----------------------------------------- | ------------------------------------------- |
| `httpOutputsFrame` | length-framed binary (`flag=1` for bytes) | default — byte-faithful, efficient          |
| `httpNdjson`       | NDJSON (one JSON line per slot)           | streaming-friendly responses, debug tooling |

For fan-out control (concurrency, byte budget, backpressure) both codecs accept
a `scheduler` option — see [`../codecs/scheduler.ts`](../codecs/scheduler.ts)
for the `Scheduler` contract. Pass `httpOutputsFrame({ scheduler })` to inject
your own concurrency policy; the default materializes all slots with
`Promise.all`.

To write a custom codec — including ones that negotiate via HTTP `Accept`
headers — implement `HttpBatchCodec` from `src/http/codec.ts`. See the design
spec at `docs/superpowers/specs/2026-06-30-operator-declared-codecs-design.md`.

**`http-get-content` is unchanged.** The custom `payloadResponseMap` surface in
`src/http-get-content/` streams payloads through the response body as before and
is not affected by this change.

## Usage

```typescript
// server side — pair with whatever your runtime offers
import { httpApi } from "@bandeira-tech/b3nd-move/http/service";
import { httpOutputsFrame } from "@bandeira-tech/b3nd-move/codecs/http";

const codec = httpOutputsFrame();
Deno.serve({ port: 3000 }, httpApi(rig, { codec }));
// or: export default { fetch: httpApi(rig, { codec }) };

// client side (anywhere fetch works)
import { HttpClient } from "@bandeira-tech/b3nd-move/http/client";

const client = new HttpClient({ url: "http://localhost:3000", codec });
await client.receive([["mutable://app/x", { name: "thing" }]]);
const [out] = await client.read(["mutable://app/x"]);
```

For local-dev convenience that wires `httpApi` plus a `stubRig`-backed runner
and a `Deno.serve` lifecycle in one go, use `deno task serve --http` (see
[`dev/serve.ts`](../../dev/serve.ts)).

## Notes

- `HttpApiOptions.statusMeta` is merged into status responses.
- `HttpClientConfig.maxUrlBytes` (default `8000`) is the longest URL a `read`
  request may have; a longer list of locators is split across requests. See
  "Long reads" above.
- CORS, auth, and any other middleware are upstream of the API — wrap the
  handler before handing it to `Deno.serve` / Hono / etc. The package ships
  `withCors(handler, { origin, methods?, headers?, maxAge? })`
  (`@bandeira-tech/b3nd-move/cors`):
  `withCors(httpApi(rig, { codec }),
  { origin: "https://app.example.com" })`.
  Credentialed flows or anything beyond these knobs is your own wrapper.
