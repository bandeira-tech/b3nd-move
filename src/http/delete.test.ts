/// <reference lib="deno.ns" />
/**
 * A delete over HTTP: `HttpClient.receive([[uri, null]])` against
 * `httpApi`, end to end. The bytes-list body cannot say "no payload", so a
 * batch that deletes travels as an outputs-frame.
 */

import { assertEquals } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { encodeBytesList } from "../codecs/bytes-list.ts";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import {
  encodeOutputsFrame,
  OUTPUTS_FRAME_TYPE,
} from "../codecs/outputs-frame.ts";
import { encodeUrlList } from "../codecs/url-list.ts";
import { HttpClient } from "./client.ts";
import { httpApi } from "./service.ts";

/** A bytes store with the b3nd-save convention: a null payload deletes. */
class Store implements ProtocolInterfaceNode {
  held = new Map<string, Uint8Array>();
  receive(outs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(outs.map(([uri, payload]) => {
      if (payload === null) {
        this.held.delete(uri);
        return { accepted: true };
      }
      if (!(payload instanceof Uint8Array)) {
        return { accepted: false, error: "payload must be bytes" };
      }
      this.held.set(uri, payload);
      return { accepted: true };
    }));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(
      urls.map((u): Output<T> => [u, (this.held.get(u) ?? null) as T]),
    );
  }
  // deno-lint-ignore require-yield
  async *observe(): AsyncIterable<readonly string[]> {
    return;
  }
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy" });
  }
}

// The operator opts in: a remote delete is a capability, not a default.
const codec = httpOutputsFrame({ deletes: true });
const enc = new TextEncoder();

/** An HttpClient whose fetch is the handler itself; records content types. */
function pair(store: Store) {
  const api = httpApi(store, { codec });
  const sent: (string | null)[] = [];
  const realFetch = globalThis.fetch;
  const client = new HttpClient({ url: "http://node.test", codec });
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname.endsWith("/receive")) {
        sent.push(req.headers.get("content-type"));
      }
      return api(req);
    }) as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  return { client, sent, run };
}

Deno.test("delete: a null payload over HTTP removes the output", async () => {
  const store = new Store();
  const { client, sent, run } = pair(store);
  await run(async () => {
    assertEquals(
      await client.receive([["mem://a", enc.encode("1")], [
        "mem://b",
        enc.encode("2"),
      ]]),
      [{ accepted: true }, { accepted: true }],
    );
    assertEquals(
      await client.receive([["mem://a", null], ["mem://c", enc.encode("3")]]),
      [{ accepted: true }, { accepted: true }],
    );
    const read = await client.read(["mem://a", "mem://b", "mem://c"]);
    assertEquals(read[0][1], null);
    assertEquals(read[1][1], enc.encode("2"));
    assertEquals(read[2][1], enc.encode("3"));
  });
  assertEquals([...store.held.keys()].sort(), ["mem://b", "mem://c"]);
  // Bytes-only batches keep the old body; only the deleting one changes.
  assertEquals(sent, ["application/octet-stream", OUTPUTS_FRAME_TYPE]);
});

Deno.test("delete: a frame whose URIs disagree with ?u= is 400", async () => {
  const api = httpApi(new Store(), { codec });
  const res = await api(
    new Request(
      `http://node.test/api/v1/receive?u=${encodeUrlList(["mem://a"])}`,
      {
        method: "POST",
        headers: { "Content-Type": OUTPUTS_FRAME_TYPE },
        body: encodeOutputsFrame([[
          "mem://other",
          null,
        ]]) as unknown as BodyInit,
      },
    ),
  );
  assertEquals(res.status, 400);
  await res.body?.cancel();
});

Deno.test("delete: the bytes-list body still stores an empty payload as empty bytes", async () => {
  const store = new Store();
  const api = httpApi(store, { codec });
  const res = await api(
    new Request(
      `http://node.test/api/v1/receive?u=${encodeUrlList(["mem://e"])}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: encodeBytesList([new Uint8Array(0)], {
          lenSize: 4,
        }) as unknown as BodyInit,
      },
    ),
  );
  assertEquals(await res.json(), [{ accepted: true }]);
  assertEquals(store.held.get("mem://e"), new Uint8Array(0));
});

Deno.test("delete: the client still refuses a payload that is neither bytes nor null", async () => {
  const { client, sent, run } = pair(new Store());
  const results = await run(() => client.receive([["mem://x", { a: 1 }]]));
  assertEquals(results[0].accepted, false);
  assertEquals(sent, []); // nothing left the client
});

const frameRequest = (outputs: Output[], type = OUTPUTS_FRAME_TYPE) =>
  new Request(
    `http://node.test/api/v1/receive?u=${
      encodeUrlList(outputs.map(([uri]) => uri))
    }`,
    {
      method: "POST",
      headers: { "Content-Type": type },
      body: encodeOutputsFrame(outputs) as unknown as BodyInit,
    },
  );

Deno.test("delete: off by default, a node answers the frame form with 400", async () => {
  const store = new Store();
  store.held.set("mem://a", enc.encode("1"));
  const api = httpApi(store, { codec: httpOutputsFrame() });
  const res = await api(frameRequest([["mem://a", null]]));
  assertEquals(res.status, 400);
  await res.body?.cancel();
  assertEquals(store.held.has("mem://a"), true); // still there
});

Deno.test("delete: the frame form carries bytes or null, never parsed JSON", async () => {
  const store = new Store();
  const res = await httpApi(store, { codec })(
    frameRequest([["mem://a", { sneaky: true }]]),
  );
  assertEquals(res.status, 400);
  await res.body?.cancel();
  assertEquals(store.held.size, 0);
});

Deno.test("delete: a look-alike media type is not the frame form", async () => {
  const store = new Store();
  store.held.set("mem://a", enc.encode("1"));
  const res = await httpApi(store, { codec })(
    frameRequest([["mem://a", null]], `${OUTPUTS_FRAME_TYPE}-v2`),
  );
  await res.body?.cancel();
  assertEquals(store.held.has("mem://a"), true);
});

Deno.test("delete: a parameter on the media type is fine", async () => {
  const store = new Store();
  store.held.set("mem://a", enc.encode("1"));
  const res = await httpApi(store, { codec })(
    frameRequest([["mem://a", null]], `${OUTPUTS_FRAME_TYPE}; v=0`),
  );
  assertEquals(await res.json(), [{ accepted: true }]);
  assertEquals(store.held.has("mem://a"), false);
});
