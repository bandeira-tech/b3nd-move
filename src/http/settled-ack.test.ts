/// <reference lib="deno.ns" />
/**
 * `httpApi(rig, { ack })`: what `accepted: true` means to a remote caller.
 *
 * The first test pins today's default on purpose. It is the reason the
 * option exists: a rig acknowledges before its connections have answered,
 * so over the wire a refused write reads as accepted.
 */

import { assertEquals } from "@std/assert";
import { connection, Rig } from "@bandeira-tech/b3nd-core/rig";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { encodeBytesList } from "../codecs/bytes-list.ts";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import { encodeUrlList } from "../codecs/url-list.ts";
import { httpApi, type HttpApiOptions } from "./service.ts";

/** A store that refuses any uri containing "full" and throws on "boom". */
class PickyStore implements ProtocolInterfaceNode {
  stored: string[] = [];
  receive(outs: Output[]): Promise<ReceiveResult[]> {
    if (outs.some(([uri]) => uri.includes("boom"))) {
      return Promise.reject(new Error("disk on fire"));
    }
    return Promise.resolve(outs.map(([uri]) => {
      if (uri.includes("full")) return { accepted: false, error: "no room" };
      this.stored.push(uri);
      return { accepted: true };
    }));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(urls.map((u): Output<T> => [u, null as T]));
  }
  // deno-lint-ignore require-yield
  async *observe(): AsyncIterable<readonly string[]> {
    return;
  }
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy" });
  }
}

const enc = new TextEncoder();
const codec = httpOutputsFrame();

async function receive(
  node: ProtocolInterfaceNode,
  uris: string[],
  ack?: HttpApiOptions["ack"],
): Promise<ReceiveResult[]> {
  const api = httpApi(node, { codec, ack });
  const res = await api(
    new Request(
      `http://node.test/api/v1/receive?u=${encodeUrlList(uris)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: encodeBytesList(uris.map((u) => enc.encode(u)), {
          lenSize: 4,
        }) as unknown as BodyInit,
      },
    ),
  );
  assertEquals(res.status, 200);
  return await res.json();
}

function rigOver(...stores: ProtocolInterfaceNode[]): Rig {
  return new Rig({
    routes: { receive: stores.map((s) => connection(s, ["**"])) },
  });
}

Deno.test("ack default: a write the store refuses is answered accepted", async () => {
  const store = new PickyStore();
  const results = await receive(rigOver(store), ["mem://a", "mem://full/b"]);
  // The false acknowledgement: the rig answered before the store did.
  assertEquals(results.map((r) => r.accepted), [true, true]);
});

Deno.test("ack settled: the answer carries what the store said", async () => {
  const store = new PickyStore();
  const results = await receive(
    rigOver(store),
    ["mem://a", "mem://full/b", "mem://c"],
    "settled",
  );
  assertEquals(results.map((r) => r.accepted), [true, false, true]);
  assertEquals(results[1].error, "no room");
  assertEquals(store.stored, ["mem://a", "mem://c"]);
});

Deno.test("ack settled: a store that throws refuses its whole batch", async () => {
  const results = await receive(
    rigOver(new PickyStore()),
    ["mem://a", "mem://boom"],
    "settled",
  );
  assertEquals(results.map((r) => r.accepted), [false, false]);
  assertEquals(results[0].error, "disk on fire");
});

Deno.test("ack settled: accepted only if every connection accepted", async () => {
  const good = new PickyStore();
  const picky = new PickyStore();
  picky.receive = (outs) =>
    Promise.resolve(outs.map(() => ({ accepted: false, error: "read-only" })));
  const results = await receive(rigOver(good, picky), ["mem://a"], "settled");
  assertEquals(results, [{ accepted: false, error: "read-only" }]);
  assertEquals(good.stored, ["mem://a"]); // the other copy did land
});

Deno.test("ack settled: a node that is not a rig answers for itself", async () => {
  const results = await receive(
    new PickyStore(),
    ["mem://a", "mem://full/b"],
    "settled",
  );
  assertEquals(results.map((r) => r.accepted), [true, false]);
});

Deno.test("ack settled: an output no connection takes is refused", async () => {
  const rig = new Rig({
    routes: { receive: [connection(new PickyStore(), ["mem://only/**"])] },
  });
  const results = await receive(
    rig,
    ["mem://only/a", "mem://elsewhere/b"],
    "settled",
  );
  assertEquals(results[0].accepted, true);
  assertEquals(results[1].accepted, false);
});
