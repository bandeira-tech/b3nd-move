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
import { receiveSettled } from "../actions/standard.ts";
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

// The rig refuses this one itself, before dispatch; the option changes
// nothing here. Kept so the two acknowledgements are seen to agree on it.
Deno.test("ack settled: an output no connection takes is refused, as it is by default", async () => {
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

// ── attribution and the bounded wait, through the action itself ──

const never = new AbortController().signal;

Deno.test("ack settled: the same uri twice in one batch, only the refused one is refused", async () => {
  const store = new PickyStore();
  // Refuse by content, so the two outputs under one uri differ in fate.
  store.receive = (outs) =>
    Promise.resolve(
      outs.map(([, payload]) =>
        new TextDecoder().decode(payload as Uint8Array) === "bad"
          ? { accepted: false, error: "bad bytes" }
          : { accepted: true }
      ),
    );
  const outputs: Output[] = [
    ["mem://same", enc.encode("good")],
    ["mem://same", enc.encode("bad")],
  ];
  const results = await receiveSettled()(rigOver(store), [outputs], never);
  assertEquals(results.map((r) => r.accepted), [true, false]);
});

/** A stand-in for a rig's operation handle, to drive the edges by hand. */
function fakeNode(
  script: (emit: (event: string, payload: unknown) => void) => Promise<unknown>,
): ProtocolInterfaceNode {
  return {
    receive(outs: Output[]) {
      const handlers = new Map<string, ((p: unknown) => unknown)[]>();
      const emit = (event: string, payload: unknown) =>
        (handlers.get(event) ?? []).forEach((h) => h(payload));
      const pipeline = Promise.resolve(outs.map(() => ({ accepted: true })));
      const settled = pipeline.then(() => script(emit));
      return Object.assign(pipeline, {
        on(event: string, handler: (p: unknown) => unknown) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        },
        settled,
      });
    },
  } as unknown as ProtocolInterfaceNode;
}

Deno.test("ack settled: a rig that never settles is answered not confirmed, not accepted", async () => {
  const stuck = fakeNode(() => new Promise(() => {}));
  const results = await receiveSettled({ timeoutMs: 20 })(
    stuck,
    [[["mem://a", enc.encode("1")]]],
    never,
  );
  assertEquals(results[0].accepted, false);
  assertEquals(results[0].error?.startsWith("not confirmed"), true);
});

Deno.test("ack settled: an aborted request stops the wait", async () => {
  const abort = new AbortController();
  const stuck = fakeNode(() => new Promise(() => {}));
  const pending = receiveSettled({ timeoutMs: 60_000 })(
    stuck,
    [[["mem://a", enc.encode("1")]]],
    abort.signal,
  );
  abort.abort();
  assertEquals((await pending)[0].accepted, false);
});

Deno.test("ack settled: a refusal it cannot attribute refuses the whole batch", async () => {
  // The refused emission carries a uri and a payload no input has, as a
  // before-hook that rewrote both would produce.
  const rewriting = fakeNode((emit) => {
    emit("route:error", { emission: ["mem://rewritten", 7], error: "no room" });
    return Promise.resolve();
  });
  const results = await receiveSettled()(
    rewriting,
    [[["mem://a", enc.encode("1")], ["mem://b", enc.encode("2")]]],
    never,
  );
  assertEquals(results.map((r) => r.accepted), [false, false]);
  assertEquals(results[0].error?.includes("no room"), true);
});

Deno.test("ack settled: a pipeline that never answers is bounded too", async () => {
  // Not even the pipeline acknowledgement arrives: a hook that never returns.
  const frozen = {
    receive() {
      return Object.assign(new Promise<ReceiveResult[]>(() => {}), {
        on() {},
        settled: new Promise(() => {}),
      });
    },
  } as unknown as ProtocolInterfaceNode;
  const results = await receiveSettled({ timeoutMs: 20 })(
    frozen,
    [[["mem://a", enc.encode("1")], ["mem://b", enc.encode("2")]]],
    never,
  );
  assertEquals(results.map((r) => r.accepted), [false, false]);
});
