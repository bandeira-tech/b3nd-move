/// <reference lib="deno.ns" />
/**
 * `copyPrefix` with `deleteSource`: the three things that must hold before
 * anything is removed. Run with `deno test conformance/move.test.ts`.
 */

// deno-lint-ignore-file no-explicit-any
import { assertEquals } from "@std/assert";
import { copyPrefix } from "./move.js";

const enc = (s: string) => new TextEncoder().encode(s);

/** A node in memory with the list-by-prefix read the move needs. */
function node(seed: Record<string, string> = {}) {
  const held = new Map<string, Uint8Array>(
    Object.entries(seed).map(([uri, text]) => [uri, enc(text)]),
  );
  const pin = {
    held,
    onRead: undefined as undefined | ((uris: string[]) => void),
    receive(outputs: [string, Uint8Array | null][]) {
      for (const [uri, payload] of outputs) {
        if (payload === null) held.delete(uri);
        else held.set(uri, payload);
      }
      return Promise.resolve(outputs.map(() => ({ accepted: true })));
    },
    read(locators: string[]) {
      pin.onRead?.(locators);
      return Promise.resolve(locators.map((locator) => {
        const q = locator.indexOf("?fn=find");
        if (q < 0) return [locator, held.get(locator) ?? null];
        const prefix = locator.slice(0, q);
        return [locator, [...held.keys()].filter((u) => u.startsWith(prefix))];
      }));
    },
  };
  return pin;
}

const P = "mem://space";

Deno.test("move: copies, verifies, then removes from the source", async () => {
  const from = node({ [`${P}/a`]: "1", [`${P}/b/c`]: "2" });
  const to = node();
  const report: any = await copyPrefix(from, to, P, { deleteSource: true });
  assertEquals([report.moved, report.removed, report.remaining], [2, 2, 0]);
  assertEquals([...to.held.keys()].sort(), [`${P}/a`, `${P}/b/c`]);
  assertEquals(from.held.size, 0);
});

Deno.test("move: refuses to delete when both ends are one store", async () => {
  const one = node({ [`${P}/a`]: "1", [`${P}/b`]: "2" });
  const report: any = await copyPrefix(one, one, P, { deleteSource: true });
  assertEquals(report.removed, 0);
  assertEquals(typeof report.deleteRefused, "string");
  assertEquals([...one.held.keys()].sort(), [`${P}/a`, `${P}/b`]); // intact
});

Deno.test("move: an output that changed after it was copied is kept", async () => {
  const from = node({ [`${P}/a`]: "1", [`${P}/b`]: "2" });
  const to = node();
  // Change `a` on the source once the copy has read it: on the first read
  // of the delete phase (it reads [a, b] again before deleting).
  let reads = 0;
  from.onRead = (uris) => {
    if (uris.length === 2 && !uris[0].includes("?") && ++reads === 2) {
      from.held.set(`${P}/a`, enc("changed"));
    }
  };
  const report: any = await copyPrefix(from, to, P, { deleteSource: true });
  assertEquals(report.moved, 2);
  assertEquals(report.removed, 1);
  assertEquals(new TextDecoder().decode(from.held.get(`${P}/a`)), "changed");
  assertEquals(from.held.has(`${P}/b`), false);
  assertEquals(report.remaining, 1);
});

Deno.test("move: without deleteSource nothing is removed", async () => {
  const from = node({ [`${P}/a`]: "1" });
  const report: any = await copyPrefix(from, node(), P);
  assertEquals([report.moved, report.removed, report.deleteRefused], [
    1,
    0,
    null,
  ]);
  assertEquals(from.held.size, 1);
});

Deno.test("move: a destination that cannot delete keeps the check mark, and the report says so", async () => {
  const from = node({ [`${P}/a`]: "1" });
  const to = node();
  const receive = to.receive.bind(to);
  // This destination ignores deletes, like a node on the released packages.
  to.receive = (outputs) => receive(outputs.filter(([, p]) => p !== null));
  const report: any = await copyPrefix(from, to, P, { deleteSource: true });
  assertEquals([report.moved, report.removed], [1, 1]);
  assertEquals(report.markLeft?.startsWith(`${P}/.move-check-`), true);
  assertEquals(to.held.has(report.markLeft), true);
});
