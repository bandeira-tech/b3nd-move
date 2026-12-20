/// <reference lib="deno.ns" />
/**
 * Listing bytes over WebSocket, end to end: `wsApi` on a loopback
 * `Deno.serve` (127.0.0.1, ephemeral port), read back with
 * `WebSocketClient`. Every frame each way is captured on the server.
 *
 * The WS twin of `../http/listing-bytes.test.ts`, for the byte-faithful
 * `wsJsonEnvelopeBase64` codec. A client that asks (`accept:
 * "application/json; outputs-frame=2"` on the read envelope) gets a
 * listing that carries bytes as `{ "$rows": … }`, its rows' bytes tagged
 * `$bytes`. Every other pairing is today's frame, byte for byte.
 */

import { assert, assertEquals } from "@std/assert";
import type { Output, ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core";
import { WebSocketClient } from "./client.ts";
import { wsApi } from "./service.ts";
import type { WsBatchCodec } from "./codec.ts";
import { wsJsonEnvelopeBase64 } from "../codecs/ws/mod.ts";
import { base64FromBytes } from "../codecs/base64.ts";
import {
  bytesRows,
  JSON_ONLY,
  jsonRows,
  LARGE,
  LARGE_COUNTS,
  largeListing,
  largeListingNode,
  largeLocator,
  LISTING,
  ListingNode,
  MIXED,
  mixedRows,
  record,
  SEARCH,
  searchRows,
  SMALL,
  smallRows,
  viaJson,
} from "../../tests/fixtures/listing-bytes.ts";

const ASK = "application/json; outputs-frame=2";

/** Today's read `data`: `$bytes` at the slot, JSON below it. */
function todaysData(outputs: Output[]): Output[] {
  return outputs.map(([uri, payload]) => [
    uri,
    payload instanceof Uint8Array
      ? { "$bytes": base64FromBytes(payload) }
      : payload,
  ]);
}

/** A client from before nested lists: it never sends the ask. */
function oldClientCodec(): WsBatchCodec {
  return { ...wsJsonEnvelopeBase64(), accept: undefined };
}

/** A server from before nested lists: it ignores the ask. */
function oldServerCodec(): WsBatchCodec {
  return { ...wsJsonEnvelopeBase64(), encodeRead: todaysData };
}

/** One read over a real loopback socket; returns outputs and raw frames. */
async function readVia(
  clientCodec: WsBatchCodec,
  serverCodec: WsBatchCodec,
  urls: string[],
  node: ProtocolInterfaceNode = new ListingNode(),
) {
  const attach = wsApi(node, { codec: serverCodec });
  const inbound: string[] = [];
  const outbound: string[] = [];
  const sockets: WebSocket[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      sockets.push(socket);
      socket.addEventListener("message", (e) => inbound.push(e.data));
      const send = socket.send.bind(socket);
      socket.send = (data: string) => {
        outbound.push(data);
        send(data);
      };
      attach(socket);
      return response;
    },
  );
  const { port } = server.addr as Deno.NetAddr;
  const client = new WebSocketClient({
    url: `ws://127.0.0.1:${port}`,
    codec: clientCodec,
    reconnect: { enabled: false },
  });
  try {
    const outputs = await client.read(urls);
    const request = JSON.parse(inbound[0]) as Record<string, unknown>;
    return { outputs, request, response: outbound[0] };
  } finally {
    await Promise.all(sockets.map(closed));
    await server.shutdown();
  }
}

function closed(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.addEventListener("close", () => resolve(), { once: true });
    try {
      socket.close();
    } catch {
      resolve();
    }
  });
}

/**
 * `WebSocketClient` has no close of its own; the server closes each
 * socket, and the client's close handler runs after the test body, as
 * in `tests/suites/move-suite.ts`.
 */
const noSanitize = { sanitizeOps: false, sanitizeResources: false };

const both = () => [wsJsonEnvelopeBase64(), wsJsonEnvelopeBase64()] as const;

Deno.test(
  "ws listing: rows keep their bytes, empty and large too",
  noSanitize,
  async () => {
    const got = await readVia(...both(), [LISTING]);
    assertEquals(got.request.accept, ASK);
    assertEquals(got.outputs, [[LISTING, bytesRows]]);
    const rows = got.outputs[0][1] as Output[];
    assert(rows[1][1] instanceof Uint8Array, "empty row is bytes");
    assertEquals((rows[1][1] as Uint8Array).length, 0);
    assert(rows[2][1] instanceof Uint8Array, "large row is bytes");
    assertEquals(rows[2][1], LARGE);
  },
);

Deno.test(
  "ws listing: the wire spells the list as $rows",
  noSanitize,
  async () => {
    const got = await readVia(...both(), [SMALL]);
    const frame = JSON.parse(got.response);
    assertEquals(frame.data, [[SMALL, {
      "$rows": [
        ["x://s/1", { "$bytes": base64FromBytes(record(1)) }],
        ["x://s/empty", { "$bytes": "" }],
        ["x://s/?cursor", { next: "x://s/*?fn=ls&after=1" }],
      ],
    }]]);
  },
);

Deno.test(
  "ws listing: bytes and JSON rows side by side",
  noSanitize,
  async () => {
    const got = await readVia(...both(), [MIXED]);
    assertEquals(got.outputs, [[MIXED, mixedRows]]);
  },
);

Deno.test(
  "ws listing: a search answer keeps its cursor slot",
  noSanitize,
  async () => {
    const got = await readVia(...both(), [SEARCH, "x://a/1"]);
    assertEquals(got.outputs, [[SEARCH, searchRows], ["x://a/1", record(1)]]);
    assertEquals((got.outputs[0][1] as Output[]).at(-1), [
      `${SEARCH}&cursor=c1`,
      { next: `${SEARCH}&cursor=c2` },
    ]);
  },
);

Deno.test(
  "ws, old client, new server: today's frame and rows",
  noSanitize,
  async () => {
    const got = await readVia(oldClientCodec(), wsJsonEnvelopeBase64(), [
      SMALL,
      "x://s/1",
    ]);
    assertEquals("accept" in got.request, false);
    const id = got.request.id;
    assertEquals(
      got.response,
      JSON.stringify({
        id,
        success: true,
        data: todaysData([[SMALL, smallRows], ["x://s/1", record(1)]]),
      }),
    );
    assertEquals(got.outputs, [
      [SMALL, viaJson(smallRows)],
      ["x://s/1", record(1)],
    ]);
  },
);

Deno.test(
  "ws, new client, old server: today's JSON rows still decode",
  noSanitize,
  async () => {
    const got = await readVia(wsJsonEnvelopeBase64(), oldServerCodec(), [
      SMALL,
    ]);
    assertEquals(got.request.accept, ASK);
    assertEquals(got.outputs, [[SMALL, viaJson(smallRows)]]);
  },
);

Deno.test(
  "ws: a JSON-only listing is the same on the wire either way",
  noSanitize,
  async () => {
    const asked = await readVia(...both(), [JSON_ONLY]);
    const unasked = await readVia(oldClientCodec(), wsJsonEnvelopeBase64(), [
      JSON_ONLY,
    ]);
    assertEquals(JSON.parse(asked.response).data, [[JSON_ONLY, jsonRows]]);
    assertEquals(
      JSON.parse(asked.response).data,
      JSON.parse(unasked.response).data,
    );
    assertEquals(asked.outputs, [[JSON_ONLY, jsonRows]]);
  },
);

Deno.test(
  "ws: a $rows-shaped JSON payload stays JSON for a client that did not ask",
  noSanitize,
  async () => {
    const lookalike = { "$rows": [["x://a/1", { "$bytes": "AQI=" }]] };
    const node = new ListingNode({ "x://l/*?fn=ls": [["x://l/1", lookalike]] });
    const got = await readVia(
      oldClientCodec(),
      wsJsonEnvelopeBase64(),
      ["x://l/1"],
      node,
    );
    assertEquals(got.outputs, [["x://l/1", lookalike]]);
  },
);

Deno.test(
  "ws: an unpaged listing of any length nests, bytes and JSON rows",
  noSanitize,
  async () => {
    const node = largeListingNode();
    for (const count of LARGE_COUNTS) {
      const url = largeLocator(count);
      const got = await readVia(...both(), [url], node);
      const [[, payload]] = JSON.parse(got.response).data;
      assertEquals(Object.keys(payload), ["$rows"], `${count} rows`);
      assertEquals(payload.$rows.length, count + 1);
      assertEquals(got.outputs, [[url, largeListing(count)]], `${count} rows`);
    }
  },
);
