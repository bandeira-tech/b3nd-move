/// <reference lib="deno.ns" />

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  decodeUrlList,
  encodeUrlList,
  splitUrlList,
  URL_LIST_MAX_COUNT,
} from "./url-list.ts";

Deno.test("encodeUrlList → decodeUrlList round-trip — single URL", () => {
  const urls = ["mutable://app/foo"];
  assertEquals(decodeUrlList(encodeUrlList(urls)), urls);
});

Deno.test("encodeUrlList → decodeUrlList round-trip — multiple URLs", () => {
  const urls = [
    "mutable://app/foo",
    "https://example.com/path?q=1",
    "b3nd://proto/v1/Thing/abc",
  ];
  assertEquals(decodeUrlList(encodeUrlList(urls)), urls);
});

Deno.test("encodeUrlList → decodeUrlList round-trip — unicode in URLs", () => {
  const urls = [
    "mutable://app/café",
    "mutable://app/日本語",
    "mutable://app/🚀",
  ];
  assertEquals(decodeUrlList(encodeUrlList(urls)), urls);
});

Deno.test("encodeUrlList → decodeUrlList round-trip — opaque query strings", () => {
  // The framer treats query strings as locator content, not as parseable
  // structure — they fly through opaquely for the persistence layer.
  const urls = [
    "mutable://app/list?after=cursor-xyz&limit=50",
    "mutable://app/search?q=hello%20world&sort=desc",
    "https://example.com/x?weird=a&b&=&%",
  ];
  assertEquals(decodeUrlList(encodeUrlList(urls)), urls);
});

Deno.test("encodeUrlList produces url-safe base64 (no +, /, =)", () => {
  // Construct a list whose bytes are likely to land on +, /, or = under
  // standard base64. Many URLs in sequence is enough.
  const urls = Array.from({ length: 32 }, (_, i) => `mutable://app/item${i}`);
  const encoded = encodeUrlList(urls);
  assert(!encoded.includes("+"), "should not contain '+'");
  assert(!encoded.includes("/"), "should not contain '/'");
  assert(!encoded.includes("="), "should not contain '='");
});

Deno.test("encodeUrlList rejects empty list", () => {
  assertThrows(() => encodeUrlList([]), TypeError);
});

Deno.test("encodeUrlList rejects empty / non-string entries", () => {
  assertThrows(() => encodeUrlList([""]), TypeError);
  assertThrows(
    () => encodeUrlList(["good", null as unknown as string]),
    TypeError,
  );
});

Deno.test("encodeUrlList rejects URLs over 65535 bytes", () => {
  assertThrows(() => encodeUrlList(["x".repeat(70000)]), RangeError);
});

Deno.test("decodeUrlList rejects malformed base64", () => {
  assertThrows(() => decodeUrlList("not!valid!base64"), TypeError);
});

Deno.test("decodeUrlList rejects truncated length prefix", () => {
  // One byte where two are needed for the u16 length prefix.
  const encoded = encodeUrlList(["a"]);
  // Truncate the encoded string mid-frame.
  const truncated = encoded.slice(0, 1);
  assertThrows(() => decodeUrlList(truncated), TypeError);
});

Deno.test("decodeUrlList enforces maxCount", () => {
  const urls = Array.from({ length: 50 }, (_, i) => `u${i}`);
  const encoded = encodeUrlList(urls);
  assertThrows(
    () => decodeUrlList(encoded, { maxCount: 10 }),
    TypeError,
    "maxCount",
  );
});

Deno.test("decodeUrlList rejects empty input", () => {
  // base64 of zero bytes.
  assertThrows(() => decodeUrlList(""), TypeError);
});

Deno.test("encodeUrlList → decodeUrlList — large but reasonable list", () => {
  const urls = Array.from(
    { length: 500 },
    (_, i) => `mutable://app/items/${i}`,
  );
  assertEquals(decodeUrlList(encodeUrlList(urls)), urls);
});

// ── splitUrlList ──

/** Locators of several sizes, multi-byte ones included. */
function mixed(n: number): string[] {
  const shapes = [
    (i: number) => `mutable://app/items/${i}`,
    (i: number) => `mutable://app/notes?fn=find&search=${"w".repeat(i % 90)}`,
    (i: number) => `mutable://app/café/日本語/${i}`,
    (i: number) => `hash://sha256/${String(i).padStart(64, "0")}`,
  ];
  return Array.from({ length: n }, (_, i) => shapes[i % shapes.length](i));
}

Deno.test("splitUrlList: the lists joined end to end are the input", () => {
  const urls = mixed(700);
  for (const maxEncodedLength of [1, 64, 500, 2000, 8000, 1e6, Infinity]) {
    const lists = splitUrlList(urls, { maxEncodedLength });
    assertEquals(lists.flat(), urls, `budget ${maxEncodedLength}`);
    assert(lists.every((l) => l.length > 0), "no empty list");
  }
});

Deno.test("splitUrlList: every list encodes within the budget", () => {
  const urls = mixed(700);
  for (const maxEncodedLength of [200, 500, 2000, 8000]) {
    for (const list of splitUrlList(urls, { maxEncodedLength })) {
      assert(encodeUrlList(list).length <= maxEncodedLength);
    }
  }
});

Deno.test("splitUrlList: a list is filled before the next one starts", () => {
  // As few lists as the order allows: the next URL never fit the list
  // before it.
  const urls = mixed(700);
  for (const maxEncodedLength of [200, 500, 2000, 8000]) {
    const lists = splitUrlList(urls, { maxEncodedLength });
    assert(lists.length > 1);
    for (let i = 0; i + 1 < lists.length; i++) {
      const overfull = [...lists[i], lists[i + 1][0]];
      assert(encodeUrlList(overfull).length > maxEncodedLength);
    }
  }
});

Deno.test("splitUrlList: the budget is exact, to the character", () => {
  // Unpadded base64 ends on 0, 2 or 3 extra characters; cover each.
  for (const tail of ["", "x", "xy"]) {
    const urls = ["mutable://app/a", "mutable://app/b", `mutable://c/${tail}`];
    const fits = encodeUrlList(urls).length;
    assertEquals(splitUrlList(urls, { maxEncodedLength: fits }), [urls]);
    assertEquals(
      splitUrlList(urls, { maxEncodedLength: fits - 1 }),
      [urls.slice(0, 2), urls.slice(2)],
    );
  }
});

Deno.test("splitUrlList: size is UTF-8 bytes, not characters", () => {
  const ascii = ["mutable://app/aaa", "mutable://app/bbb"];
  const wide = ["mutable://app/日本語", "mutable://app/ひらが"];
  assertEquals(ascii[0].length, wide[0].length);
  const maxEncodedLength = encodeUrlList(ascii).length;
  assertEquals(splitUrlList(ascii, { maxEncodedLength }).length, 1);
  assertEquals(splitUrlList(wide, { maxEncodedLength }).length, 2);
});

Deno.test("splitUrlList: a list holds at most maxCount URLs", () => {
  const urls = Array.from({ length: 2500 }, (_, i) => `u${i}`);
  const byDefault = splitUrlList(urls, { maxEncodedLength: Infinity });
  assertEquals(byDefault.map((l) => l.length), [1024, 1024, 452]);
  const byTen = splitUrlList(urls.slice(0, 25), {
    maxEncodedLength: Infinity,
    maxCount: 10,
  });
  assertEquals(byTen.map((l) => l.length), [10, 10, 5]);
});

Deno.test("splitUrlList: URL_LIST_MAX_COUNT is the most decodeUrlList takes by default", () => {
  const urls = Array.from(
    { length: URL_LIST_MAX_COUNT + 1 },
    (_, i) => `u${i}`,
  );
  assertEquals(decodeUrlList(encodeUrlList(urls.slice(1))).length, 1024);
  assertThrows(() => decodeUrlList(encodeUrlList(urls)), TypeError, "maxCount");
  // …so every list of a default split decodes.
  for (const list of splitUrlList(urls, { maxEncodedLength: Infinity })) {
    assertEquals(decodeUrlList(encodeUrlList(list)), list);
  }
});

Deno.test("splitUrlList: a URL longer than the budget gets a list of its own", () => {
  const long = `mutable://app/notes?search=${"w".repeat(500)}`;
  const urls = ["mutable://app/a", "mutable://app/b", long, "mutable://app/c"];
  assertEquals(
    splitUrlList(urls, { maxEncodedLength: 100 }),
    [urls.slice(0, 2), [long], ["mutable://app/c"]],
  );
  // A budget nothing fits (even none at all) sends each URL alone.
  for (const maxEncodedLength of [3, 0, -50]) {
    assertEquals(
      splitUrlList(urls, { maxEncodedLength }),
      urls.map((u) => [u]),
    );
  }
});

Deno.test("splitUrlList: an empty input splits into no lists", () => {
  assertEquals(splitUrlList([], { maxEncodedLength: 100 }), []);
});

Deno.test("splitUrlList: refuses what encodeUrlList refuses, up front", () => {
  const good = Array.from({ length: 50 }, (_, i) => `mutable://app/${i}`);
  const opts = { maxEncodedLength: 100 };
  assertThrows(() => splitUrlList([...good, ""], opts), TypeError);
  assertThrows(
    () => splitUrlList([...good, null as unknown as string], opts),
    TypeError,
  );
  // Same error, same words, as the encoder gives for the same URL.
  const tooLong = "x".repeat(70000);
  let fromEncoder = "";
  try {
    encodeUrlList([tooLong]);
  } catch (e) {
    fromEncoder = (e as Error).message;
  }
  assertThrows(
    () => splitUrlList([...good, tooLong], opts),
    RangeError,
    fromEncoder,
  );
  // 65535 bytes is the ceiling, and it is allowed.
  const atCeiling = "x".repeat(65535);
  assertEquals(splitUrlList([atCeiling], opts), [[atCeiling]]);
});
