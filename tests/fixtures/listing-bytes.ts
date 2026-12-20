/**
 * Shared fixtures for the listing-bytes tests of every transport.
 *
 * A node answers a listing read (`?fn=ls`, `?fn=search`, …) with one
 * Output whose payload is a list of `[uri, payload]` rows, the last of
 * which is a cursor row. These fixtures cover the shapes each transport
 * must round-trip byte for byte when the client asks for nested lists:
 * bytes rows (including empty and large ones), a mix of bytes and JSON
 * rows, and a search answer with a `[locator&cursor=…, { next }]` slot.
 *
 * Publish-excluded test support (`tests/` in `deno.json`).
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";

const enc = new TextEncoder();

/** A small JSON record as bytes. */
export function record(i: number): Uint8Array {
  return enc.encode(JSON.stringify({ i, body: `record ${i}` }));
}

/** `n` deterministic bytes covering every byte value. */
export function noise(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** One MiB, so a nested row is larger than any URI or JSON row. */
export const LARGE = noise(1 << 20);

export const LISTING = "x://a/*?fn=ls";

/** Bytes rows, including an empty one and a large one, then a cursor. */
export const bytesRows: Output[] = [
  ["x://a/1", record(1)],
  ["x://a/empty", new Uint8Array(0)],
  ["x://a/large", LARGE],
  ["x://a/2", record(2)],
  ["x://a/?cursor", { next: "x://a/*?fn=ls&after=2" }],
];

export const MIXED = "x://m/*?fn=ls";

/** Bytes and JSON rows side by side. */
export const mixedRows: Output[] = [
  ["x://m/bytes", record(1)],
  ["x://m/object", { name: "thing", tags: ["a", "b"] }],
  ["x://m/string", "plain text"],
  ["x://m/number", 42],
  ["x://m/miss", null],
  ["x://m/empty", new Uint8Array(0)],
  ["x://m/array", [1, 2, 3]],
  ["x://m/noise", noise(300, 7)],
];

export const SEARCH = "x://a/*?fn=search&q=record";

/** A search answer: hits, then the cursor slot `[locator&cursor=…, { next }]`. */
export const searchRows: Output[] = [
  ["x://a/1", record(1)],
  ["x://a/2", record(2)],
  ["x://a/3", noise(64, 3)],
  [`${SEARCH}&cursor=c1`, { next: `${SEARCH}&cursor=c2` }],
];

/** A listing with JSON rows only: nothing to nest. */
export const JSON_ONLY = "x://j/*?fn=ls";
export const jsonRows: Output[] = [
  ["x://j/1", { n: 1 }],
  ["x://j/?cursor", { next: null }],
];

/** A small bytes listing, for comparing wire bodies against today's. */
export const SMALL = "x://s/*?fn=ls";
export const smallRows: Output[] = [
  ["x://s/1", record(1)],
  ["x://s/empty", new Uint8Array(0)],
  ["x://s/?cursor", { next: "x://s/*?fn=ls&after=1" }],
];

/** Every listing above, by locator. */
export const listings: Record<string, Output[]> = {
  [LISTING]: bytesRows,
  [MIXED]: mixedRows,
  [SEARCH]: searchRows,
  [JSON_ONLY]: jsonRows,
  [SMALL]: smallRows,
};

/**
 * A representative listing for wire measurements: `count` rows of
 * `size`-byte JSON records stored as bytes, then a cursor row.
 */
export function representativeListing(count = 100, size = 500): Output[] {
  const rows: Output[] = [];
  for (let i = 0; i < count; i++) {
    const head = JSON.stringify({ i, kind: "record", body: "" });
    const body = "x".repeat(Math.max(0, size - head.length));
    rows.push([
      `x://r/${String(i).padStart(4, "0")}`,
      enc.encode(JSON.stringify({ i, kind: "record", body })),
    ]);
  }
  rows.push(["x://r/?cursor", { next: `x://r/*?fn=ls&after=${count - 1}` }]);
  return rows;
}

/**
 * Row counts for an unpaged listing around the old nested-frame cutoff.
 * The outputs-frame used to count a nested frame's rows against
 * `maxCount` (1,024 slots), so a listing of 1,024 rows or more plus its
 * cursor went out as JSON rows even when the reader asked for nesting.
 */
export const LARGE_COUNTS = [999, 1000, 1001, 1023, 1024, 5000];

/** The locator of `largeListing(count)`. */
export function largeLocator(count: number): string {
  return `x://big/${count}/*?fn=ls`;
}

/**
 * An unpaged listing of `count` rows mixing bytes and JSON: byte records,
 * then every third row a JSON object, every seventh an empty byte row,
 * then a cursor row.
 */
export function largeListing(count: number): Output[] {
  const rows: Output[] = [];
  for (let i = 0; i < count; i++) {
    const uri = `x://big/${count}/${String(i).padStart(5, "0")}`;
    if (i % 3 === 1) rows.push([uri, { i, kind: "json" }]);
    else if (i % 7 === 6) rows.push([uri, new Uint8Array(0)]);
    else rows.push([uri, record(i)]);
  }
  rows.push([`x://big/${count}/?cursor`, { next: null }]);
  return rows;
}

/** A node answering `largeLocator(n)` for every `n` in `LARGE_COUNTS`. */
export function largeListingNode(): ListingNode {
  return new ListingNode(
    Object.fromEntries(
      LARGE_COUNTS.map((n) => [largeLocator(n), largeListing(n)]),
    ),
  );
}

/**
 * A node that answers each locator in `lists` with its rows, and any
 * other URL with the row stored under it (or `null`).
 */
export class ListingNode implements ProtocolInterfaceNode {
  constructor(private lists: Record<string, Output[]> = listings) {}
  receive(msgs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(msgs.map(() => ({ accepted: true })));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(urls.map((url) => {
      const list = this.lists[url];
      if (list) return [url, list] as Output<T>;
      for (const rows of Object.values(this.lists)) {
        const row = rows.find(([u]) => u === url);
        if (row) return [url, row[1]] as Output<T>;
      }
      return [url, null] as Output<T>;
    }));
  }
  async *observe(): AsyncIterable<readonly string[]> {}
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy" });
  }
}

/** What one stubbed `fetch` exchange carried. */
export interface Seen {
  accept: string | null;
  contentType: string | null;
  body: Uint8Array;
}

/** Route `fetch` into `handler`; capture each request's ask and response. */
export function serve(handler: (req: Request) => Promise<Response>) {
  const original = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const res = await handler(req);
    const body = new Uint8Array(await res.arrayBuffer());
    seen.push({
      accept: req.headers.get("Accept"),
      contentType: res.headers.get("Content-Type"),
      body,
    });
    return new Response(body as unknown as BodyInit, {
      status: res.status,
      headers: res.headers,
    });
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

/**
 * `payload` with every `Uint8Array` replaced by what `JSON.stringify`
 * then `JSON.parse` make of it, `{ "0": n, … }`: today's shape for a
 * row's bytes on every JSON path.
 */
export function viaJson(payload: unknown): unknown {
  return JSON.parse(JSON.stringify(payload));
}
