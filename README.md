# B3nd Move

Encoding, transport, decoding. The moving layer for B3nd.

For each supported transport, `b3nd-move` ships two halves over a `Rig`: a
**service** (incoming bytes → decode → drive the rig → encode → outgoing bytes)
and a **client** that implements `ProtocolInterfaceNode`. The client side is the
load-bearing detail — a client speaking one wire drops into a rig route exactly
like an in-process node, so any rig can be served over any subset of HTTP,
WebSocket, gRPC-over-HTTP, and MCP while its individual routes are backed by
`b3nd-move` clients pointing at upstream nodes on whatever wire they happen to
speak.

## Example: HTTP-backed reads, WS-backed receives, served over gRPC

```typescript
import { connection, Rig } from "@bandeira-tech/b3nd-core";
import { HttpClient } from "@bandeira-tech/b3nd-move/http/client";
import { WebSocketClient } from "@bandeira-tech/b3nd-move/ws/client";
import { grpcHttpApi } from "@bandeira-tech/b3nd-move/grpc/http/service";
import { httpOutputsFrame } from "@bandeira-tech/b3nd-move/codecs/http";
import { wsJsonEnvelope } from "@bandeira-tech/b3nd-move/codecs/ws";
import { grpcProto } from "@bandeira-tech/b3nd-move/codecs/grpc";

const reads = new HttpClient({
  url: "https://content.example.com",
  codec: httpOutputsFrame(),
});
const writes = new WebSocketClient({
  url: "wss://ingest.example.com",
  codec: wsJsonEnvelope(),
});

const rig = new Rig({
  routes: {
    read: [connection(reads, ["*"])],
    receive: [connection(writes, ["*"])],
  },
});

Deno.serve({ port: 50051 }, grpcHttpApi(rig, { codec: grpcProto() }));
```

A gRPC client hits one endpoint; reads fan out to the HTTP upstream, receives
fan out to the WS upstream. Swap `grpcHttpApi` for `httpApi`, `wsApi`, or any
custom service handler without touching the rig.

## Building custom network APIs

Two layers sit beneath the stock `httpApi` / `wsApi` / `grpcHttpApi` handlers.
Pick the higher one when you can; drop a level when you can't.

The **content facets** front one URI of `rig.read` / `rig.receive` with a
host-controlled response shape or body decoder — for consumers that can't speak
the JSON wire (`<img src>`, file uploads, CDNs):

```typescript
import { httpGetContentApi } from "@bandeira-tech/b3nd-move/http-get-content/service";
import { payloadResponseMap as map } from "@bandeira-tech/b3nd-move/http-get-content/payload-response-map";

Deno.serve(
  { port: 3000 },
  httpGetContentApi(rig, {
    payloadResponseMap: map.byExtension({
      png: map.fromField("bytes", { contentType: "image/png" }),
      json: map.json(),
      "*": map.json(),
    }),
  }),
);
```

For anything else, build a `Route` directly — `on` matches the request, `decode`
produces the action's args, `action` does the work (typically one of the
standard rig-bound actions), `encode` shapes the wire response:

```typescript
import {
  dispatchHttp,
  httpRequest,
  route,
} from "@bandeira-tech/b3nd-move/http/router";
import { readAction } from "@bandeira-tech/b3nd-move/actions/standard";
import { json } from "@bandeira-tech/b3nd-move/http/wire";
import { NotFound } from "@bandeira-tech/b3nd-move/router/errors";

const getThing = route({
  on: httpRequest("GET", "/things/:id"),
  decode: ({ params }) =>
    [[`mutable://things/${params.id}`]] as readonly [string[]],
  action: readAction,
  encode: ([output]) => {
    if (!output || output[1] == null) throw new NotFound();
    return json(output[1]);
  },
});

Deno.serve({ port: 3000 }, (req) => dispatchHttp(rig, [getThing], req));
```

## Transports

Each transport's wire format, route table, and `preSend` hook shape are
documented in its own README. Every layer lives in one file with no barrel
re-exports; runtime binding (`Deno.serve`, `node:http`, framework adapters) is
the host's job. A `deno task serve` helper at [`dev/serve.ts`](./dev/serve.ts)
wires a stub rig to any combination of transports for ad-hoc testing.

| Transport                                                                   | Expected encoding (outbound)       | Expected decoding (inbound)              | Surface                                                                                           |
| --------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [HTTP](./src/http/) — `http/{service,client}`                               | JSON                               | JSON + urlsafe-b64 URI lists + raw bytes | Full PIN (service + client)                                                                       |
| [WebSocket](./src/ws/) — `ws/{service,client}`                              | JSON envelope per frame            | JSON envelope per frame                  | Full PIN (service + client)                                                                       |
| [gRPC-over-HTTP](./src/grpc/http/) — `grpc/http/{service,client}`           | protobuf / JSON (per req)          | protobuf / JSON (per req)                | Full PIN (service + client)                                                                       |
| [MCP](./src/mcp/) — `mcp/service` · `mcp/http/service` · `mcp/ws/service`   | JSON-RPC                           | JSON-RPC                                 | Service only; rig surfaced as MCP tools/resources (stdio: dev-only · Streamable HTTP · WebSocket) |
| [HTTP GET content](./src/http-get-content/) — `http-get-content/service`    | host-shaped (`payloadResponseMap`) | URI in path                              | Custom — single-URI `rig.read` facet                                                              |
| [HTTP POST content](./src/http-post-content/) — `http-post-content/service` | JSON (`ReceiveResult`)             | host-shaped (`payloadDecoder`)           | Custom — single-URI `rig.receive` facet                                                           |

Shared building blocks live under [`codecs/`](./src/codecs/) (symmetric
encode/decode pairs), `router/{route,errors}` + `http/{router,wire}` +
`actions/standard` (route construction), and `grpc/proto/{types,convert}`
(generated protobuf + b3nd converters).

## Limits

**A read of many locators.** How many locators one `read` call carries depends
on where the transport puts them.

| Transport      | Locators travel in           | One call carries                                                                 |
| -------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| HTTP           | the request URL (`?u=`)      | any number: `HttpClient.read` splits a list too long for one URL across requests |
| WebSocket      | one JSON frame               | what one frame holds: 64 MiB in Deno 2.9, `TransportError: socket error` past it |
| gRPC-over-HTTP | the request body             | no ceiling in this package (500,000 locators measured)                           |
| MCP            | the tool call's JSON message | no ceiling in this package (500,000 locators measured over Streamable HTTP)      |

Over HTTP one URL has three ceilings, measured on Deno 2.9: `fetch` refuses a
URL over 65,534 bytes (`Invalid URL`), `Deno.serve` answers `400` once the
request line and headers pass about 64 KiB, and `httpApi` decodes at most 1,024
locators from one request whatever their size. With 48-byte locators that is 980
in one request; with 194-byte ones (a `?search=` term and a cursor), 250.
`node:http` and `Bun.serve` stop at about 16 KiB, and a proxy is often lower.

So `HttpClient.read` packs the locators, in order, into requests whose URL is at
most `maxUrlBytes` bytes (default `8000`, the length RFC 9110 asks every HTTP
sender and recipient to support) and that hold at most 1,024 locators each. It
sends them one after the other and returns the answers joined in the order the
locators were given. A list that fits one URL is one request, as before. A
request that fails fails the whole read: it throws, later requests are not sent,
and no partial answer is returned. The wire is unchanged, so servers already
deployed answer a client that splits.

```typescript
// Fewer, larger requests when every hop is known to take long URLs.
const reads = new HttpClient({ url, codec, maxUrlBytes: 60_000 });
```

`receive` and `observe` over HTTP carry their strings in the URL too and are not
split; past the same ceilings one call fails. The measurements, the size of a
locator in the URL, and the knob are in [`src/http/`](./src/http/README.md)
under "Long reads".

## Development

```bash
deno task check
deno task test
deno task build:npm   # universal slices → ./npm/
```

One-time per clone, install the pre-push hook so the fast CI subset (type check,
lint, fmt --check, unit, in-process integration) runs locally before every push:

```bash
deno task hooks:install
```

Bypass with `git push --no-verify` when you really need to.

## Release rule

Releasing any `@bandeira-tech` package requires, **same day**: bumping its pin
in every direct workspace consumer and publishing their patch releases. The
`dep-drift` CI job (running on every PR and weekly) fails when a pin lags JSR
latest — a failing dep-drift check blocks the PR.

Run `deno task check:deps` locally before opening a PR that touches pins.

## Related

- [b3nd-core](https://github.com/bandeira-tech/b3nd-core) — `Rig`,
  `ProtocolInterfaceNode`, shared types
- [b3nd-canon](https://github.com/bandeira-tech/b3nd-canon) — protocol-building
  toolkit

## License

MIT
