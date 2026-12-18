/// <reference lib="deno.ns" />
/**
 * Removal is an agreement, and it travels as an ordinary `receive`.
 *
 * The binding has no delete. A sender cannot make a node forget, and cannot
 * check that it has; all it can do is send an output the two of them agreed
 * to read as "stop serving this", and then see what a `read` answers.
 *
 * These tests show two spellings of such an agreement over the unchanged
 * wire (`?u=` + a bytes-list body). In both, the agreement lives in the
 * node's program and handler, where its operator put it. Nothing in the
 * codec, the client or the store knows about it.
 *
 *   1. in the payload: the parties store JSON, and agreed that the JSON
 *      value `null` nullifies a URI;
 *   2. in the URI: an output sent to `retract://…` withdraws the same path
 *      under `mem://…`.
 */

import { assertEquals } from "@std/assert";
import { connection, Rig } from "@bandeira-tech/b3nd-core/rig";
import type {
  CodeHandler,
  Output,
  Program,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import { HttpClient } from "./client.ts";
import { httpApi } from "./service.ts";

/** A bytes store. Like the b3nd-save stores, it drops a URI on a null payload. */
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

const codec = httpOutputsFrame();
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Serve `node` over HTTP and hand back a client whose fetch is that handler. */
function served(node: ProtocolInterfaceNode) {
  const api = httpApi(node, { codec, ack: "settled" });
  const bodies: (string | null)[] = [];
  const realFetch = globalThis.fetch;
  const client = new HttpClient({ url: "http://node.test", codec });
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname.endsWith("/receive")) {
        bodies.push(req.headers.get("content-type"));
      }
      return api(req);
    }) as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  return { client, bodies, run };
}

Deno.test("removal by agreement, in the payload: JSON null nullifies a URI", async () => {
  const store = new Store();
  // The operator's side of the agreement: under mem://notes payloads are
  // JSON, and the value null means "stop serving this URI".
  const notes: Program = ([, payload]) => {
    try {
      const value = JSON.parse(dec.decode(payload as Uint8Array));
      return Promise.resolve({ code: value === null ? "notes:null" : "ok" });
    } catch {
      return Promise.resolve({ code: "ok" });
    }
  };
  const nullify: CodeHandler = ([uri]) => Promise.resolve([[uri, null]]);
  const rig = new Rig({
    routes: {
      receive: [connection(store, ["**"])],
      read: [connection(store, ["**"])],
    },
    programs: { "mem://notes": notes },
    handlers: { "notes:null": nullify },
  });

  const { client, bodies, run } = served(rig);
  await run(async () => {
    await client.receive([
      ["mem://notes/1", enc.encode('{"text":"hi"}')],
      ["mem://notes/2", enc.encode('{"text":"stay"}')],
    ]);
    assertEquals(
      await client.receive([["mem://notes/1", enc.encode("null")]]),
      [{ accepted: true }],
    );
    const read = await client.read(["mem://notes/1", "mem://notes/2"]);
    assertEquals(read[0][1], null);
    assertEquals(read[1][1], enc.encode('{"text":"stay"}'));
  });
  assertEquals([...store.held.keys()], ["mem://notes/2"]);
  // Every body on the wire was the one bytes form. There is no other.
  assertEquals([...new Set(bodies)], ["application/octet-stream"]);
});

Deno.test("removal by agreement, in the URI: retract://… withdraws mem://…", async () => {
  const store = new Store();
  // The operator's side: anything sent to retract://notes/<path> withdraws
  // mem://notes/<path>. The payload is not read; it could carry a reason.
  const retract: Program = () => Promise.resolve({ code: "retract" });
  const withdraw: CodeHandler = ([uri]) =>
    Promise.resolve([[uri.replace(/^retract:/, "mem:"), null]]);
  const rig = new Rig({
    routes: {
      // A rig wants a route for every URI it is handed, so the operator
      // names retract:// here. The handler replaces the output, so nothing
      // is ever stored under it.
      receive: [connection(store, ["mem://**", "retract://**"])],
      read: [connection(store, ["mem://**"])],
    },
    programs: { "retract://notes": retract },
    handlers: { retract: withdraw },
  });

  const { client, run } = served(rig);
  await run(async () => {
    await client.receive([
      ["mem://notes/1", enc.encode("one")],
      ["mem://notes/2", enc.encode("two")],
    ]);
    assertEquals(
      await client.receive([["retract://notes/1", enc.encode("moved away")]]),
      [{ accepted: true }],
    );
    const read = await client.read(["mem://notes/1", "mem://notes/2"]);
    assertEquals(read[0][1], null);
    assertEquals(read[1][1], enc.encode("two"));
  });
  // Only mem://notes/2 is held: the retraction itself was not stored.
  assertEquals([...store.held.keys()], ["mem://notes/2"]);
});

Deno.test("no agreement, no removal: the client will not send a null payload", async () => {
  const store = new Store();
  const { client, bodies, run } = served(store);
  await run(async () => {
    await client.receive([["mem://a", enc.encode("1")]]);
    const [answer] = await client.receive([["mem://a", null]]);
    assertEquals(answer.accepted, false);
    assertEquals((await client.read(["mem://a"]))[0][1], enc.encode("1"));
  });
  // The refused batch never left the client.
  assertEquals(bodies.length, 1);
  assertEquals([...store.held.keys()], ["mem://a"]);
});

Deno.test("an empty payload is a value, not a removal", async () => {
  const store = new Store();
  const { client, run } = served(store);
  await run(async () => {
    await client.receive([["mem://e", new Uint8Array(0)]]);
    assertEquals((await client.read(["mem://e"]))[0][1], new Uint8Array(0));
  });
  assertEquals([...store.held.keys()], ["mem://e"]);
});
