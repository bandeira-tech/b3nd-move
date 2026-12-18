/// <reference lib="deno.ns" />
/**
 * An assistant, a bytes node, and what each MCP option makes of the pair.
 * Driven through `mcpHttpApi` with real JSON-RPC, over a real `Rig`.
 */

import { assertEquals } from "@std/assert";
import { connection, Rig } from "@bandeira-tech/b3nd-core/rig";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import {
  mcpJsonOverBytes,
  mcpTextJsonStringify,
} from "../../codecs/mcp/mod.ts";
import type { McpServerOptions } from "../service.ts";
import { mcpHttpApi } from "./service.ts";

/** Stores bytes and nothing else, as every bytes node does. */
class BytesStore implements ProtocolInterfaceNode {
  held = new Map<string, Uint8Array>();
  receive(outs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(outs.map(([uri, payload]) => {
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

function node(store: BytesStore): Rig {
  const c = connection(store, ["**"]);
  return new Rig({ routes: { receive: [c], read: [c] } });
}

let id = 0;
async function call(
  api: (req: Request) => Promise<Response>,
  name: string,
  args: unknown,
): Promise<unknown> {
  const res = await api(
    new Request("http://node.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const raw = await res.text();
  // Unary JSON, or one SSE `data:` line carrying the same message.
  const body = raw.startsWith("{")
    ? raw
    : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(JSON.parse(body).result.content[0].text);
}

const URI = "mutable://open/notes/1";
const note = { text: "written by an assistant" };
const serve = (store: BytesStore, opts: McpServerOptions) =>
  mcpHttpApi(node(store), opts);

Deno.test("assistant, default codec and ack: told accepted, nothing stored", async () => {
  const store = new BytesStore();
  const api = serve(store, { codec: mcpTextJsonStringify() });
  const answer = await call(api, "b3nd_receive", { messages: [[URI, note]] });
  assertEquals(answer, [{ uri: URI, accepted: true }]);
  assertEquals(store.held.size, 0); // the store refused it
});

Deno.test("assistant, default codec with ack settled: told the truth", async () => {
  const store = new BytesStore();
  const api = serve(store, { codec: mcpTextJsonStringify(), ack: "settled" });
  const answer = await call(api, "b3nd_receive", { messages: [[URI, note]] });
  assertEquals(answer, [
    { uri: URI, accepted: false, error: "payload must be bytes" },
  ]);
});

Deno.test("assistant, json-over-bytes with ack settled: writes and reads a bytes node", async () => {
  const store = new BytesStore();
  const api = serve(store, { codec: mcpJsonOverBytes(), ack: "settled" });
  const answer = await call(api, "b3nd_receive", { messages: [[URI, note]] });
  assertEquals(answer, [{ uri: URI, accepted: true }]);
  assertEquals(
    new TextDecoder().decode(store.held.get(URI)),
    JSON.stringify(note),
  );
  // What a web app wrote as bytes, the assistant reads as JSON.
  store.held.set(
    "mutable://open/notes/2",
    new TextEncoder().encode('{"text":"written by a web app"}'),
  );
  const read = await call(api, "b3nd_read", {
    urls: [URI, "mutable://open/notes/2", "mutable://open/notes/none"],
  });
  assertEquals(read, [
    { uri: URI, payload: note },
    {
      uri: "mutable://open/notes/2",
      payload: { text: "written by a web app" },
    },
    { uri: "mutable://open/notes/none", payload: null },
  ]);
});
