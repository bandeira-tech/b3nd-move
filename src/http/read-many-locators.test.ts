/// <reference lib="deno.ns" />
/**
 * HttpClient.read() with more locators than one URL can carry.
 *
 * A read's locators ride in the request URL (`?u=<b64>`), and a URL has
 * a ceiling. Measured on Deno 2.9 with 48-byte locators: 980 in one
 * request are answered, 981 are refused by the server (`400`, the
 * request head passes 64 KiB) and 1,000 never leave the client (`fetch`
 * throws `Invalid URL` past 65,534 bytes). Short locators hit a third
 * cap first: the server decodes at most 1,024 per list.
 *
 * `HttpClient.read` therefore splits a long list across requests. These
 * tests drive the real `httpApi` over a loopback socket and pin what
 * the split promises: every locator answered, in the caller's order; no
 * request over the URL budget or the per-list count; one request when
 * the list fits; the first failed request fails the read.
 *
 * The server here is `httpApi` as deployed — the split changes nothing
 * on the wire, so it is also the "old server" a new client must still
 * read from.
 */

import { assertEquals, assertRejects } from "@std/assert";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { HttpClient, type HttpClientConfig } from "./client.ts";
import { httpApi } from "./service.ts";
import { httpOutputsFrame } from "../codecs/http/mod.ts";
import { decodeUrlList } from "../codecs/url-list.ts";
import { RequestError, TransportError } from "../errors.ts";
import { stubRig } from "../../tests/rigs/stub.ts";

const codec = httpOutputsFrame();

/** The client's default URL budget, in bytes. */
const DEFAULT_URL_BYTES = 8000;
/** Most locators a deployed server decodes from one `?u=` list. */
const LIST_MAX = 1024;

/** One read request as the server saw it. */
interface Seen {
  /** Length of the whole request URL, in bytes. */
  urlBytes: number;
  /** How many locators its `?u=` list carried. */
  locators: number;
  /** Bytes of request body. A read has none. */
  bodyBytes: number;
}

type Answer = Response | Promise<Response>;
type Handler = (req: Request) => Answer;
/** Stands in front of the API; `nth` counts requests from 1. */
type Gate = (req: Request, api: Handler, nth: number) => Answer;

/**
 * Boot `httpApi` over the stub rig on a loopback port. Records every
 * request; `gate`, when given, stands in front of the API the way a
 * proxy or a failing node would.
 */
function serve(
  config: Partial<HttpClientConfig> = {},
  gate?: Gate,
): { client: HttpClient; seen: Seen[]; stop: () => Promise<void> } {
  const api = httpApi(stubRig(), { codec });
  const seen: Seen[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (req) => {
      const u = new URL(req.url).searchParams.get("u");
      seen.push({
        urlBytes: req.url.length,
        locators: u ? decodeUrlList(u, { maxCount: Infinity }).length : 0,
        bodyBytes: (await req.clone().arrayBuffer()).byteLength,
      });
      return gate ? gate(req, api, seen.length) : api(req);
    },
  );
  const { port } = server.addr as Deno.NetAddr;
  const client = new HttpClient({
    url: `http://127.0.0.1:${port}`,
    codec,
    ...config,
  });
  return { client, seen, stop: () => server.shutdown() };
}

/** A 48-byte point locator; every seventh one is a miss on the stub. */
function note(i: number): string {
  return i % 7 === 3
    ? `mutable://t/users/alice/__miss__/${String(i).padStart(15, "0")}`
    : `mutable://t/users/alice/notes/${String(i).padStart(18, "0")}`;
}

/** An 18-byte point locator. */
function short(i: number): string {
  return `mutable://t/${String(i).padStart(6, "0")}`;
}

/** A listing locator with a search term and a cursor: 191 bytes. */
function search(i: number): string {
  return `mutable://t/users/alice/notes?fn=find&search=${"w".repeat(40)}` +
    `&cursor=${String(i).padStart(88, "0")}&limit=100`;
}

/** What the stub rig answers for `urls`, slot for slot. */
function expected(urls: string[]): Output[] {
  return urls.map((url) => [
    url,
    url.includes("/__miss__/") ? null : { echo: url },
  ]);
}

function list(n: number, shape: (i: number) => string): string[] {
  return Array.from({ length: n }, (_, i) => shape(i));
}

// ── the finding ──

Deno.test("read: 1,000 locators come back whole, in the caller's order", async () => {
  // The measured failure: 800 of these were answered and 1,000 threw
  // `Invalid URL`, because one URL carried them all.
  const { client, seen, stop } = serve();
  try {
    const urls = list(1000, note);
    for (const url of urls) assertEquals(url.length, 48);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.reduce((sum, r) => sum + r.locators, 0), 1000);
  } finally {
    await stop();
  }
});

Deno.test("read: 1,025 short locators pass the server's 1,024-per-list cap", async () => {
  // Short locators fit the URL and hit the count cap instead: one list
  // of 1,025 is answered `400 bytes list exceeds maxCount=1024`.
  const { client, seen, stop } = serve({ maxUrlBytes: 60_000 });
  try {
    const urls = list(1025, short);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.map((r) => r.locators), [LIST_MAX, 1]);
  } finally {
    await stop();
  }
});

// ── what every request looks like ──

Deno.test("read: 5,000 locators — no request passes the URL budget or the list cap", async () => {
  const { client, seen, stop } = serve();
  try {
    const urls = list(5000, note);
    assertEquals(await client.read(urls), expected(urls));
    for (const r of seen) {
      assertEquals(r.urlBytes <= DEFAULT_URL_BYTES, true, `${r.urlBytes} B`);
      assertEquals(r.locators <= LIST_MAX, true);
      assertEquals(r.bodyBytes, 0);
    }
    // 48-byte locators pack 119 to an 8,000-byte URL: the budget is
    // used, not just respected.
    assertEquals(seen.length, Math.ceil(5000 / 119));
    assertEquals(seen[0].locators, 119);
  } finally {
    await stop();
  }
});

Deno.test("read: long locators are split by bytes, not by count", async () => {
  // Locators with `?search=` and a cursor are four times the size of a
  // point locator, so a count-based split would overshoot the URL.
  const { client, seen, stop } = serve();
  try {
    const urls = list(300, search);
    for (const url of urls) assertEquals(url.length, 191);
    assertEquals(await client.read(urls), expected(urls));
    for (const r of seen) {
      assertEquals(r.urlBytes <= DEFAULT_URL_BYTES, true, `${r.urlBytes} B`);
    }
    assertEquals(seen[0].locators, 30);
    assertEquals(seen.length, 10);
  } finally {
    await stop();
  }
});

Deno.test("read: a list that fits one URL is still one request", async () => {
  const { client, seen, stop } = serve();
  try {
    const urls = list(119, note);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.length, 1);
    assertEquals(seen[0].locators, 119);
  } finally {
    await stop();
  }
});

Deno.test("read: locators of mixed sizes keep their order across requests", async () => {
  const { client, seen, stop } = serve();
  try {
    const urls = list(900, (i) => [note, short, search][i % 3](i));
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.length > 1, true);
  } finally {
    await stop();
  }
});

// ── servers and hops already deployed ──

Deno.test("read: a hop that refuses URLs over 8 KB still answers a long read", async () => {
  // Stands in for a proxy with the common 8 KB request-line cap in
  // front of an unchanged node: the read needs no knob to get through.
  const { client, seen, stop } = serve(
    {},
    (req, api) =>
      req.url.length > 8192
        ? new Response("URI Too Long", { status: 414 })
        : api(req),
  );
  try {
    const urls = list(3000, note);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.length, Math.ceil(3000 / 119));
  } finally {
    await stop();
  }
});

Deno.test("read: maxUrlBytes raises the budget; a list still holds at most 1,024", async () => {
  // A caller that knows its path takes long URLs asks for fewer, larger
  // requests. The per-list count still applies, or the server would
  // refuse the list whatever its size.
  const { client, seen, stop } = serve({ maxUrlBytes: 60_000 });
  try {
    const urls = list(3000, short);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.map((r) => r.locators), [LIST_MAX, LIST_MAX, 952]);
    for (const r of seen) assertEquals(r.urlBytes <= 60_000, true);
  } finally {
    await stop();
  }
});

Deno.test("read: maxUrlBytes lowers the budget for a tighter hop", async () => {
  const { client, seen, stop } = serve(
    { maxUrlBytes: 2000 },
    (req, api) =>
      req.url.length > 2000
        ? new Response("URI Too Long", { status: 414 })
        : api(req),
  );
  try {
    const urls = list(500, note);
    assertEquals(await client.read(urls), expected(urls));
    for (const r of seen) assertEquals(r.urlBytes <= 2000, true);
    assertEquals(seen[0].locators, 29);
  } finally {
    await stop();
  }
});

Deno.test("read: a locator longer than the budget travels alone, in place", async () => {
  // Nothing is refused on the client: a locator that cannot fit is sent
  // by itself, as it always was, and its neighbours are still packed.
  const { client, seen, stop } = serve();
  try {
    const big = `mutable://t/notes?fn=find&search=${"w".repeat(9000)}`;
    const urls = [...list(10, short), big, ...list(10, note)];
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.map((r) => r.locators), [10, 1, 10]);
    assertEquals(seen[1].urlBytes > DEFAULT_URL_BYTES, true);
  } finally {
    await stop();
  }
});

// ── failure ──

Deno.test("read: a failed request fails the read and stops it", async () => {
  // Same rule as a read of one request: no partial answer. The third
  // request fails, so the fourth is never sent.
  const { client, seen, stop } = serve(
    {},
    (req, api, nth) =>
      nth === 3
        ? new Response("boom", {
          status: 500,
          statusText: "Internal Server Error",
        })
        : api(req),
  );
  try {
    const err = await assertRejects(
      () => client.read(list(1000, note)),
      RequestError,
    );
    assertEquals(err.status, 500);
    assertEquals(err.body, "boom");
    assertEquals(err.operation, "read");
    assertEquals(err.transport, "http");
    assertEquals(seen.length, 3);
  } finally {
    await stop();
  }
});

Deno.test("read: an answer that does not decode fails the read", async () => {
  const { client, seen, stop } = serve(
    {},
    (req, api, nth) =>
      nth === 2
        ? new Response(new Uint8Array([0xff, 0xff, 0xff]), { status: 200 })
        : api(req),
  );
  try {
    const err = await assertRejects(
      () => client.read(list(1000, note)),
      RequestError,
    );
    assertEquals(err.operation, "read");
    assertEquals(seen.length, 2);
  } finally {
    await stop();
  }
});

Deno.test("read: a network failure on a later request fails the read", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (input, init) => {
    calls++;
    if (calls === 2) return Promise.reject(new Error("connection reset"));
    return original(input, init);
  };
  const { client, seen, stop } = serve();
  try {
    await assertRejects(
      () => client.read(list(1000, note)),
      TransportError,
      "connection reset",
    );
    assertEquals(calls, 2);
    assertEquals(seen.length, 1);
  } finally {
    globalThis.fetch = original;
    await stop();
  }
});

Deno.test("read: a locator that cannot be encoded fails before any request", async () => {
  const { client, seen, stop } = serve();
  try {
    await assertRejects(
      () => client.read([...list(2000, note), ""]),
      TypeError,
      "non-empty string",
    );
    await assertRejects(
      () => client.read([...list(2000, note), "x".repeat(70_000)]),
      RangeError,
    );
    assertEquals(seen.length, 0);
  } finally {
    await stop();
  }
});

// ── the rest of the client's contract ──

Deno.test("read: preSend runs for every request of a split read", async () => {
  let hooked = 0;
  const { client, seen, stop } = serve({
    preSend: (r) => {
      hooked++;
      r.headers.set("Authorization", "Bearer token");
    },
  });
  try {
    const urls = list(500, note);
    assertEquals(await client.read(urls), expected(urls));
    assertEquals(seen.length, Math.ceil(500 / 119));
    assertEquals(hooked, seen.length);
  } finally {
    await stop();
  }
});

Deno.test("config: maxUrlBytes must be a positive number", () => {
  for (const bad of [0, -1, NaN]) {
    let threw = false;
    try {
      new HttpClient({ url: "http://h", codec, maxUrlBytes: bad });
    } catch (e) {
      threw = e instanceof RangeError;
    }
    assertEquals(threw, true, `maxUrlBytes=${bad}`);
  }
});
