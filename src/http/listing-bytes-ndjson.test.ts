/// <reference lib="deno.ns" />
/**
 * Listing bytes over HTTP with the NDJSON codec, end to end: `httpApi`
 * served through a stubbed global `fetch`, read back with `HttpClient`.
 * No socket.
 *
 * The NDJSON twin of `listing-bytes.test.ts`. A client that asks
 * (`Accept: application/x-ndjson; outputs-frame=2`) gets a listing that
 * carries bytes as `{ "$rows": … }`, its rows' bytes tagged `$bytes`,
 * under a `Content-Type` with the same parameter. Every other pairing
 * is today's wire, byte for byte.
 */

import { assert, assertEquals } from "@std/assert";
import type { Output, ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core";
import { HttpClient } from "./client.ts";
import { httpApi } from "./service.ts";
import { httpNdjson } from "../codecs/http/mod.ts";
import { base64FromBytes } from "../codecs/base64.ts";
import type { HttpBatchCodec } from "./codec.ts";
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
  serve,
  SMALL,
  smallRows,
  viaJson,
} from "../../tests/fixtures/listing-bytes.ts";

const ASK = "application/x-ndjson; outputs-frame=2";

/** Today's NDJSON read body: `$bytes` at the slot, JSON below it. */
function todaysBody(outputs: Output[]): Uint8Array {
  return new TextEncoder().encode(
    outputs.map(([uri, payload]) =>
      JSON.stringify({
        uri,
        payload: payload instanceof Uint8Array
          ? { "$bytes": base64FromBytes(payload) }
          : payload,
      }) + "\n"
    ).join(""),
  );
}

/** A client from before nested lists: it never sends the ask. */
function oldClientCodec(): HttpBatchCodec {
  return { ...httpNdjson(), accept: undefined };
}

/** A server from before nested lists: it ignores the ask. */
function oldServerCodec(): HttpBatchCodec {
  return {
    ...httpNdjson(),
    encode: (outputs) =>
      new Response(todaysBody(outputs) as unknown as BodyInit, {
        headers: { "Content-Type": "application/x-ndjson" },
      }),
  };
}

async function readVia(
  clientCodec: HttpBatchCodec,
  serverCodec: HttpBatchCodec,
  urls: string[],
  node: ProtocolInterfaceNode = new ListingNode(),
) {
  const { seen, restore } = serve(httpApi(node, { codec: serverCodec }));
  try {
    const client = new HttpClient({ url: "http://node", codec: clientCodec });
    const outputs = await client.read(urls);
    return { outputs, ...seen[0] };
  } finally {
    restore();
  }
}

const both = () => [httpNdjson(), httpNdjson()] as const;

Deno.test("ndjson listing: rows keep their bytes, empty and large too", async () => {
  const got = await readVia(...both(), [LISTING]);
  assertEquals(got.accept, ASK);
  assertEquals(got.contentType, ASK);
  assertEquals(got.outputs, [[LISTING, bytesRows]]);
  const rows = got.outputs[0][1] as Output[];
  assert(rows[1][1] instanceof Uint8Array, "empty row is bytes");
  assertEquals((rows[1][1] as Uint8Array).length, 0);
  assert(rows[2][1] instanceof Uint8Array, "large row is bytes");
  assertEquals(rows[2][1], LARGE);
});

Deno.test("ndjson listing: the wire spells the list as $rows", async () => {
  const got = await readVia(...both(), [SMALL]);
  const line = JSON.parse(new TextDecoder().decode(got.body));
  assertEquals(line, {
    uri: SMALL,
    payload: {
      "$rows": [
        ["x://s/1", { "$bytes": base64FromBytes(record(1)) }],
        ["x://s/empty", { "$bytes": "" }],
        ["x://s/?cursor", { next: "x://s/*?fn=ls&after=1" }],
      ],
    },
  });
});

Deno.test("ndjson listing: bytes and JSON rows side by side", async () => {
  const got = await readVia(...both(), [MIXED]);
  assertEquals(got.outputs, [[MIXED, mixedRows]]);
});

Deno.test("ndjson listing: a search answer keeps its cursor slot", async () => {
  const got = await readVia(...both(), [SEARCH, "x://a/1"]);
  assertEquals(got.outputs, [[SEARCH, searchRows], ["x://a/1", record(1)]]);
  const rows = got.outputs[0][1] as Output[];
  assertEquals(rows.at(-1), [
    `${SEARCH}&cursor=c1`,
    { next: `${SEARCH}&cursor=c2` },
  ]);
});

Deno.test("ndjson, old client, new server: today's body and rows", async () => {
  const got = await readVia(oldClientCodec(), httpNdjson(), [
    SMALL,
    "x://s/1",
  ]);
  assertEquals(got.accept, null);
  assertEquals(got.contentType, "application/x-ndjson");
  assertEquals(
    got.body,
    todaysBody([[SMALL, smallRows], ["x://s/1", record(1)]]),
  );
  assertEquals(got.outputs, [
    [SMALL, viaJson(smallRows)],
    ["x://s/1", record(1)],
  ]);
});

Deno.test("ndjson, new client, old server: today's JSON rows still decode", async () => {
  const got = await readVia(httpNdjson(), oldServerCodec(), [SMALL]);
  assertEquals(got.accept, ASK);
  assertEquals(got.contentType, "application/x-ndjson");
  assertEquals(got.outputs, [[SMALL, viaJson(smallRows)]]);
});

Deno.test("ndjson: a JSON-only listing is the same on the wire either way", async () => {
  const asked = await readVia(...both(), [JSON_ONLY]);
  const unasked = await readVia(oldClientCodec(), httpNdjson(), [JSON_ONLY]);
  assertEquals(asked.body, unasked.body);
  assertEquals(asked.outputs, [[JSON_ONLY, jsonRows]]);
});

Deno.test("ndjson: a $rows-shaped JSON payload stays JSON unless the server nested", async () => {
  const lookalike = { "$rows": [["x://a/1", { "$bytes": "AQI=" }]] };
  const node = new ListingNode({ "x://l/*?fn=ls": [["x://l/1", lookalike]] });
  const old = await readVia(oldClientCodec(), httpNdjson(), ["x://l/1"], node);
  assertEquals(old.outputs, [["x://l/1", lookalike]]);
  const fromOld = await readVia(httpNdjson(), oldServerCodec(), [
    "x://l/1",
  ], node);
  assertEquals(fromOld.outputs, [["x://l/1", lookalike]]);
});

Deno.test("ndjson: an unpaged listing of any length nests, bytes and JSON rows", async () => {
  const node = largeListingNode();
  for (const count of LARGE_COUNTS) {
    const url = largeLocator(count);
    const got = await readVia(httpNdjson(), httpNdjson(), [url], node);
    assertEquals(got.contentType, ASK, `${count} rows`);
    const line = JSON.parse(new TextDecoder().decode(got.body));
    assertEquals(Object.keys(line.payload), ["$rows"], `${count} rows`);
    assertEquals(line.payload.$rows.length, count + 1);
    assertEquals(got.outputs, [[url, largeListing(count)]], `${count} rows`);
  }
});
