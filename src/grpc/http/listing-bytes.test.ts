/// <reference lib="deno.ns" />
/**
 * Listing bytes over gRPC-HTTP, end to end: `grpcHttpApi` served through
 * a stubbed global `fetch`, read back with `GrpcHttpClient` in both wire
 * encodings. No socket.
 *
 * The gRPC twin of `../../http/listing-bytes.test.ts`. A client that asks
 * (`Accept: application/proto; outputs-frame=2, application/json;
 * outputs-frame=2`) gets a listing that carries bytes as
 * `OutputProto.rows`, one `OutputProto` per row. Every other pairing is
 * today's message, byte for byte.
 */

import { assert, assertEquals } from "@std/assert";
import {
  create,
  fromBinary,
  fromJson,
  type JsonValue,
  toBinary,
  toJson,
} from "@bufbuild/protobuf";
import type { Output, ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core";
import { GrpcHttpClient } from "./client.ts";
import { grpcHttpApi } from "./service.ts";
import type { GrpcBatchCodec } from "./codec.ts";
import { grpcProto } from "../../codecs/grpc/mod.ts";
import { outputToProto } from "../proto/convert.ts";
import { type ReadResponse, ReadResponseSchema } from "../proto/gen/b3nd_pb.ts";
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
} from "../../../tests/fixtures/listing-bytes.ts";

const ASK =
  "application/proto; outputs-frame=2, application/json; outputs-frame=2";

/** Today's ReadResponse: every slot through `outputToProto`. */
function todaysMessage(outputs: Output[]): ReadResponse {
  return create(ReadResponseSchema, {
    results: outputs.map((out) => outputToProto(out)),
  });
}

/** Today's response body in `binary` or JSON. */
function todaysBody(outputs: Output[], binary: boolean): Uint8Array {
  const msg = todaysMessage(outputs);
  return binary
    ? toBinary(ReadResponseSchema, msg)
    : new TextEncoder().encode(JSON.stringify(toJson(ReadResponseSchema, msg)));
}

/** Parse a captured response body back into a ReadResponse. */
function parse(body: Uint8Array, binary: boolean): ReadResponse {
  return binary ? fromBinary(ReadResponseSchema, body) : fromJson(
    ReadResponseSchema,
    JSON.parse(new TextDecoder().decode(body)) as JsonValue,
  );
}

/** A client from before nested lists: it never sends the ask. */
function oldClientCodec(): GrpcBatchCodec {
  return { ...grpcProto(), accept: undefined };
}

/** A server from before nested lists: it ignores the ask. */
function oldServerCodec(): GrpcBatchCodec {
  return { ...grpcProto(), encodeRead: todaysMessage };
}

async function readVia(
  clientCodec: GrpcBatchCodec,
  serverCodec: GrpcBatchCodec,
  urls: string[],
  binary: boolean,
  node: ProtocolInterfaceNode = new ListingNode(),
) {
  const { seen, restore } = serve(
    grpcHttpApi(node, { codec: serverCodec }),
  );
  try {
    const client = new GrpcHttpClient({
      url: "http://node",
      codec: clientCodec,
      binary,
    });
    const outputs = await client.read(urls);
    return { outputs, ...seen[0], message: parse(seen[0].body, binary) };
  } finally {
    restore();
  }
}

for (const binary of [true, false]) {
  const enc = binary ? "binary" : "json";
  const both = () => [grpcProto(), grpcProto()] as const;

  Deno.test(`grpc-${enc} listing: rows keep their bytes, empty and large too`, async () => {
    const got = await readVia(...both(), [LISTING], binary);
    assertEquals(got.accept, ASK);
    assertEquals(got.message.results[0].rows.length, bytesRows.length);
    assertEquals(got.message.results[0].payload.length, 0);
    assertEquals(got.outputs, [[LISTING, bytesRows]]);
    const rows = got.outputs[0][1] as Output[];
    assert(rows[1][1] instanceof Uint8Array, "empty row is bytes");
    assertEquals((rows[1][1] as Uint8Array).length, 0);
    assertEquals(rows[2][1], LARGE);
  });

  Deno.test(`grpc-${enc} listing: bytes and JSON rows side by side`, async () => {
    const got = await readVia(...both(), [MIXED], binary);
    assertEquals(got.outputs, [[MIXED, mixedRows]]);
    const flags = got.message.results[0].rows.map((r) => r.payloadIsBinary);
    assertEquals(flags, mixedRows.map(([, p]) => p instanceof Uint8Array));
  });

  Deno.test(`grpc-${enc} listing: a search answer keeps its cursor slot`, async () => {
    const got = await readVia(...both(), [SEARCH, "x://a/1"], binary);
    assertEquals(got.outputs, [[SEARCH, searchRows], ["x://a/1", record(1)]]);
    const cursor = got.message.results[0].rows.at(-1)!;
    assertEquals(cursor.uri, `${SEARCH}&cursor=c1`);
    assertEquals(cursor.payloadIsBinary, false);
    assertEquals((got.outputs[0][1] as Output[]).at(-1), [
      `${SEARCH}&cursor=c1`,
      { next: `${SEARCH}&cursor=c2` },
    ]);
  });

  Deno.test(`grpc-${enc}, old client, new server: today's message and rows`, async () => {
    const urls = [SMALL, "x://s/1"];
    const got = await readVia(oldClientCodec(), grpcProto(), urls, binary);
    assertEquals(got.accept, null);
    assertEquals(
      got.body,
      todaysBody([[SMALL, smallRows], ["x://s/1", record(1)]], binary),
    );
    assertEquals(got.outputs, [
      [SMALL, viaJson(smallRows)],
      ["x://s/1", record(1)],
    ]);
  });

  Deno.test(`grpc-${enc}, new client, old server: today's JSON rows still decode`, async () => {
    const got = await readVia(grpcProto(), oldServerCodec(), [SMALL], binary);
    assertEquals(got.accept, ASK);
    assertEquals(got.message.results[0].rows.length, 0);
    assertEquals(got.outputs, [[SMALL, viaJson(smallRows)]]);
  });

  Deno.test(`grpc-${enc}: a JSON-only listing is the same on the wire either way`, async () => {
    const asked = await readVia(...both(), [JSON_ONLY], binary);
    const unasked = await readVia(
      oldClientCodec(),
      grpcProto(),
      [JSON_ONLY],
      binary,
    );
    assertEquals(asked.body, unasked.body);
    assertEquals(asked.outputs, [[JSON_ONLY, jsonRows]]);
  });
}

Deno.test("grpc: the ask counts only for the encoding the server answers in", async () => {
  const jsonOnly: GrpcBatchCodec = {
    ...grpcProto(),
    accept: "application/json; outputs-frame=2",
  };
  const binary = await readVia(jsonOnly, grpcProto(), [SMALL], true);
  assertEquals(binary.body, todaysBody([[SMALL, smallRows]], true));
  const json = await readVia(jsonOnly, grpcProto(), [SMALL], false);
  assertEquals(json.outputs, [[SMALL, smallRows]]);
});

Deno.test("grpc: encodeRead without a request answers as before", async () => {
  const codec = grpcProto();
  const outputs: Output[] = [[SMALL, smallRows]];
  const msg = await codec.encodeRead(outputs, {
    signal: new AbortController().signal,
  });
  assertEquals(
    toBinary(ReadResponseSchema, msg),
    todaysBody(outputs, true),
  );
});

for (const binary of [true, false]) {
  const name = binary ? "binary" : "JSON";
  Deno.test(`grpc ${name}: an unpaged listing of any length nests, bytes and JSON rows`, async () => {
    const node = largeListingNode();
    for (const count of LARGE_COUNTS) {
      const url = largeLocator(count);
      const got = await readVia(grpcProto(), grpcProto(), [url], binary, node);
      const [slot] = parse(got.body, binary).results;
      assertEquals(slot.rows.length, count + 1, `${count} rows`);
      assertEquals(got.outputs, [[url, largeListing(count)]], `${count} rows`);
    }
  });
}
