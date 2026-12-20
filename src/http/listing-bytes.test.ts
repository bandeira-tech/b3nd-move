/// <reference lib="deno.ns" />
/**
 * Listing bytes over HTTP, end to end: `httpApi` served through a stubbed
 * global `fetch`, read back with `HttpClient`. No socket.
 *
 * A listing read is answered as one Output whose payload is an array of
 * rows. Before nested frames, every `Uint8Array` row payload crossed the
 * wire as JSON (`{"0":123,…}`), while a point read of the same record came
 * back as bytes. These tests pin the rows to the point read, and pin each
 * pairing of a client that asks for nested frames (or not) with a server
 * that honours the ask (or not).
 */

import { assert, assertEquals } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { HttpClient } from "./client.ts";
import { httpApi } from "./service.ts";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import { encodeOutputsFrame } from "../codecs/outputs-frame.ts";
import { withCors } from "../cors.ts";
import type { HttpBatchCodec } from "./codec.ts";
import {
  LARGE_COUNTS,
  largeListing,
  largeListingNode,
  largeLocator,
} from "../../tests/fixtures/listing-bytes.ts";

const enc = new TextEncoder();

function record(i: number): Uint8Array {
  return enc.encode(JSON.stringify({ i, body: `record ${i}` }));
}

/** A node holding three byte records under `x://a/`, listed with a cursor. */
class ListingNode implements ProtocolInterfaceNode {
  constructor(private rows: Output[]) {}
  receive(msgs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(msgs.map(() => ({ accepted: true })));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(urls.map((url) => {
      if (url.includes("?fn=ls")) {
        return [url, this.rows] as Output<T>;
      }
      const row = this.rows.find(([u]) => u === url);
      return [url, row ? row[1] : null] as Output<T>;
    }));
  }
  async *observe(): AsyncIterable<readonly string[]> {}
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy" });
  }
}

const rows: Output[] = [
  ["x://a/1", record(1)],
  ["x://a/2", record(2)],
  ["x://a/3", record(3)],
  ["x://a/?cursor", { next: "x://a/*?fn=ls&after=3" }],
];

/** Route `fetch` into `handler`; return the captured request and response bodies. */
function serve(handler: (req: Request) => Promise<Response>) {
  const original = globalThis.fetch;
  const seen: { accept: string | null; body: Uint8Array }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const res = await handler(req);
    const body = new Uint8Array(await res.arrayBuffer());
    seen.push({ accept: req.headers.get("Accept"), body });
    return new Response(body as unknown as BodyInit, {
      status: res.status,
      headers: res.headers,
    });
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

const LISTING = "x://a/*?fn=ls";

/** A client from before nested frames: it never sends the ask. */
function oldClientCodec(): HttpBatchCodec {
  return { ...httpOutputsFrame(), accept: undefined };
}

/** A server from before nested frames: it ignores the ask. */
function oldServerCodec(): HttpBatchCodec {
  return {
    ...httpOutputsFrame(),
    encode: (outputs) =>
      new Response(encodeOutputsFrame(outputs) as unknown as BodyInit, {
        headers: { "Content-Type": "application/octet-stream" },
      }),
  };
}

/** The top-level slot flags of an outputs-frame body. */
function flagsOf(buf: Uint8Array): number[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const flags: number[] = [];
  let off = 0;
  while (off < buf.length) {
    flags.push(buf[off]);
    off += 3 + view.getUint16(off + 1, false);
    off += 4 + view.getUint32(off, false);
  }
  return flags;
}

/** Read `urls` from `node` with a client codec against a server codec. */
async function readVia(
  node: ProtocolInterfaceNode,
  clientCodec: HttpBatchCodec,
  serverCodec: HttpBatchCodec,
  urls: string[],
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

Deno.test("listing over HTTP: rows keep their bytes, like a point read", async () => {
  const codec = httpOutputsFrame();
  const { restore } = serve(httpApi(new ListingNode(rows), { codec }));
  try {
    const client = new HttpClient({ url: "http://node", codec });
    const [[, point]] = await client.read(["x://a/2"]);
    assert(point instanceof Uint8Array, "point read is bytes");
    const [[, listed]] = await client.read(["x://a/*?fn=ls"]);
    const listedRows = listed as Output[];
    assert(listedRows[1][1] instanceof Uint8Array, "listed row is bytes");
    assertEquals(listedRows[1][1], point);
    assertEquals(listedRows, rows);
  } finally {
    restore();
  }
});

Deno.test("new client, new server: the listing is a nested frame", async () => {
  const codec = httpOutputsFrame();
  const got = await readVia(new ListingNode(rows), codec, codec, [LISTING]);
  assertEquals(got.accept, "application/octet-stream; outputs-frame=2");
  assertEquals(flagsOf(got.body), [2]);
  assertEquals(got.outputs, [[LISTING, rows]]);
});

Deno.test("new client, old server: today's JSON rows still decode", async () => {
  const got = await readVia(
    new ListingNode(rows),
    httpOutputsFrame(),
    oldServerCodec(),
    [LISTING],
  );
  assertEquals(flagsOf(got.body), [0]);
  const [[, listed]] = got.outputs;
  const [uri, payload] = (listed as Output[])[0];
  assertEquals(uri, "x://a/1");
  assertEquals(payload, { ...record(1) });
});

Deno.test("old client, new server: no flag 2, the frame is today's", async () => {
  const got = await readVia(
    new ListingNode(rows),
    oldClientCodec(),
    httpOutputsFrame(),
    [LISTING, "x://a/1"],
  );
  assertEquals(got.accept, null);
  assertEquals(flagsOf(got.body), [0, 1]);
  assertEquals(
    got.body,
    encodeOutputsFrame([[LISTING, rows], ["x://a/1", record(1)]]),
  );
});

Deno.test("a listing without bytes is the same on the wire either way", async () => {
  const jsonRows: Output[] = [
    ["x://a/1", { n: 1 }],
    ["x://a/?cursor", { next: null }],
  ];
  const node = new ListingNode(jsonRows);
  const asked = await readVia(
    node,
    httpOutputsFrame(),
    httpOutputsFrame(),
    [LISTING],
  );
  const unasked = await readVia(
    node,
    oldClientCodec(),
    httpOutputsFrame(),
    [LISTING],
  );
  assertEquals(asked.body, unasked.body);
  assertEquals(asked.outputs, [[LISTING, jsonRows]]);
});

Deno.test("the ask survives withCors", async () => {
  const codec = httpOutputsFrame();
  const handler = withCors(
    httpApi(new ListingNode(rows), { codec }),
    { origin: "*" },
  );
  const { seen, restore } = serve(handler);
  try {
    const client = new HttpClient({ url: "http://node", codec });
    assertEquals(await client.read([LISTING]), [[LISTING, rows]]);
    assertEquals(flagsOf(seen[0].body), [2]);
  } finally {
    restore();
  }
});

Deno.test("an unpaged listing of any length nests, bytes and JSON rows", async () => {
  const node = largeListingNode();
  const codec = httpOutputsFrame();
  for (const count of LARGE_COUNTS) {
    const url = largeLocator(count);
    const got = await readVia(node, codec, codec, [url]);
    assertEquals(flagsOf(got.body), [2], `${count} rows`);
    assertEquals(got.outputs, [[url, largeListing(count)]], `${count} rows`);
    const unasked = await readVia(node, oldClientCodec(), codec, [url]);
    assertEquals(flagsOf(unasked.body), [0], `${count} rows, not asked`);
    assert(got.body.length * 3 < unasked.body.length, `${count} rows: smaller`);
  }
});
