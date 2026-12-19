/// <reference lib="deno.ns" />
/**
 * HttpClient: the fetch it is given, and the deadline on a whole request.
 *
 * Two things a caller could not do before. Reach a node that has no
 * public address (a Worker service binding, a handler in the same
 * process), because the client always called the global `fetch`. And
 * bound a request whose answer starts and then stalls, because the
 * timer stopped once the response head arrived.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import { TimeoutError } from "../errors.ts";
import { HttpClient } from "./client.ts";
import { httpApi } from "./service.ts";

const codec = httpOutputsFrame();
const bytes = (text: string) => new TextEncoder().encode(text);

/** A bytes store that tells an observer about one change and then ends. */
class Store implements ProtocolInterfaceNode {
  held = new Map<string, Uint8Array>();
  receive(outs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(outs.map(([uri, payload]) => {
      this.held.set(uri, payload as Uint8Array);
      return { accepted: true };
    }));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(
      urls.map((u): Output<T> => [u, (this.held.get(u) ?? null) as T]),
    );
  }
  async *observe(): AsyncIterable<readonly string[]> {
    yield ["mem://a/1"];
  }
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy", message: "in process" });
  }
}

/** Replace the global fetch with one that fails the test if it is called. */
function forbidGlobalFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("the global fetch was called");
  };
  return () => {
    globalThis.fetch = original;
  };
}

// ── the fetch it is given ───────────────────────────────────────────

Deno.test("fetch option: a node in the same process answers every operation, with no socket", async () => {
  const restore = forbidGlobalFetch();
  try {
    const store = new Store();
    const handle = httpApi(store, { codec });
    const seen: string[] = [];
    const client = new HttpClient({
      url: "http://in-process",
      codec,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return await handle(request);
      },
    });

    assertEquals((await client.status()).status, "healthy");
    assertEquals(
      await client.receive([["mem://a/1", bytes("one")]]),
      [{ accepted: true }],
    );
    const [[uri, payload], [, miss]] = await client.read<Uint8Array | null>([
      "mem://a/1",
      "mem://a/none",
    ]);
    assertEquals(uri, "mem://a/1");
    assertEquals(payload, bytes("one"));
    assertEquals(miss, null);
    const batches: (readonly string[])[] = [];
    for await (
      const batch of client.observe(
        ["mem://a/*"],
        new AbortController().signal,
      )
    ) batches.push(batch);
    assertEquals(batches, [["mem://a/1"]]);

    assertEquals(seen, [
      "GET /api/v1/status",
      "POST /api/v1/receive",
      "POST /api/v1/read",
      "POST /api/v1/observe",
    ]);
  } finally {
    restore();
  }
});

Deno.test("fetch option: the request it receives carries the client's headers and the preSend hook's", async () => {
  const restore = forbidGlobalFetch();
  try {
    let got: Headers | undefined;
    const client = new HttpClient({
      url: "http://node",
      codec,
      headers: { "x-from": "config" },
      preSend: (r) => r.headers.set("authorization", "Bearer t"),
      fetch: (_input, init) => {
        got = new Headers(init?.headers);
        return Promise.resolve(Response.json({ status: "healthy" }));
      },
    });
    await client.status();
    assertEquals(got?.get("x-from"), "config");
    assertEquals(got?.get("authorization"), "Bearer t");
  } finally {
    restore();
  }
});

Deno.test("fetch option: without one, the global is looked up at each call", async () => {
  const client = new HttpClient({ url: "http://node", codec });
  const original = globalThis.fetch;
  let calls = 0;
  // Replaced after the client was made, as a polyfill or a test would.
  globalThis.fetch = () => {
    calls++;
    return Promise.resolve(Response.json({ status: "healthy" }));
  };
  try {
    assertEquals((await client.status()).status, "healthy");
    assertEquals(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

// ── the deadline on a whole request ─────────────────────────────────

/**
 * A response whose head arrives at once and whose body sends two bytes
 * and then nothing. With `signal` it fails when the request is aborted,
 * as a real fetch does; without, it never ends.
 */
function stalls(signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0, 0]));
      signal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("aborted", "AbortError"));
        } catch { /* already closed */ }
      }, { once: true });
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
  });
}

Deno.test("timeout: a read whose answer starts and then stalls times out", async () => {
  const client = new HttpClient({
    url: "http://node",
    codec,
    timeout: 40,
    fetch: (_input, init) => Promise.resolve(stalls(init?.signal)),
  });
  const started = performance.now();
  const error = await assertRejects(
    () => client.read(["mem://a/1"]),
    TimeoutError,
  );
  assertEquals(error.timeoutMs, 40);
  assert(/read timed out after 40ms/.test(error.message), error.message);
  assert(performance.now() - started < 1000, "it waited far past its deadline");
});

Deno.test("timeout: a stalled answer to receive refuses every output, and to status reads unhealthy", async () => {
  const client = new HttpClient({
    url: "http://node",
    codec,
    timeout: 40,
    fetch: (_input, init) => Promise.resolve(stalls(init?.signal)),
  });
  const results = await client.receive([
    ["mem://a/1", bytes("one")],
    ["mem://a/2", bytes("two")],
  ]);
  assertEquals(results.map((r) => r.accepted), [false, false]);
  assert(/receive timed out after 40ms/.test(results[0].error ?? ""));
  const status = await client.status();
  assertEquals(status.status, "unhealthy");
  assert(/status timed out after 40ms/.test(status.message ?? ""));
});

Deno.test("timeout: holds when the fetch ignores its signal, before the head and after it", async () => {
  const never = new HttpClient({
    url: "http://node",
    codec,
    timeout: 40,
    fetch: () => new Promise<Response>(() => {}),
  });
  await assertRejects(() => never.read(["mem://a/1"]), TimeoutError);

  const deaf = new HttpClient({
    url: "http://node",
    codec,
    timeout: 40,
    fetch: () => Promise.resolve(stalls()),
  });
  await assertRejects(() => deaf.read(["mem://a/1"]), TimeoutError);
});

Deno.test("timeout: the signal the fetch was given is aborted when the deadline passes", async () => {
  let signal: AbortSignal | undefined;
  const client = new HttpClient({
    url: "http://node",
    codec,
    timeout: 40,
    fetch: (_input, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    },
  });
  await assertRejects(() => client.read(["mem://a/1"]), TimeoutError);
  assertEquals(signal?.aborted, true);
});

Deno.test("timeout: an answer that arrives in pieces inside the deadline is read whole", async () => {
  const store = new Store();
  store.held.set("mem://a/1", bytes("one"));
  const handle = httpApi(store, { codec });
  const client = new HttpClient({
    url: "http://in-process",
    codec,
    timeout: 2000,
    fetch: async (input, init) => {
      const whole = new Uint8Array(
        await (await handle(new Request(input, init))).arrayBuffer(),
      );
      // The same answer, one byte every few milliseconds.
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (at >= whole.length) return controller.close();
          await new Promise((r) => setTimeout(r, 2));
          controller.enqueue(whole.slice(at, ++at));
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const [[, payload]] = await client.read<Uint8Array>(["mem://a/1"]);
  assertEquals(payload, bytes("one"));
});
