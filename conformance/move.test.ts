/// <reference lib="deno.ns" />
/**
 * `copyPrefix` with `retract`: the three things that must hold before the
 * source is asked to stop serving anything, and that the spelling of that
 * request is the caller's. Run with `deno test conformance/move.test.ts`.
 */

// deno-lint-ignore-file no-explicit-any
import { assertEquals } from "@std/assert";
import { copyPrefix } from "./move.js";

const enc = (s: string) => new TextEncoder().encode(s);

type Out = [string, Uint8Array | null];

/**
 * A node in memory with the list-by-prefix read the move needs. Its
 * agreement with its callers: a null payload stops it serving the URI.
 */
function node(seed: Record<string, string> = {}) {
  const held = new Map<string, Uint8Array>(
    Object.entries(seed).map(([uri, text]) => [uri, enc(text)]),
  );
  const pin = {
    held,
    onRead: undefined as undefined | ((uris: string[]) => void),
    receive(outputs: Out[]) {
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

/** The agreement of `node()`, as the caller spells it. */
const byNull = (uri: string): Out => [uri, null];
const bothByNull = { from: byNull, to: byNull };

const P = "mem://space";

Deno.test("move: copies, verifies, then retracts from the source", async () => {
  const from = node({ [`${P}/a`]: "1", [`${P}/b/c`]: "2" });
  const to = node();
  const report: any = await copyPrefix(from, to, P, { retract: bothByNull });
  assertEquals([report.moved, report.retracted, report.remaining], [2, 2, 0]);
  assertEquals([...to.held.keys()].sort(), [`${P}/a`, `${P}/b/c`]);
  assertEquals(from.held.size, 0);
  assertEquals(report.markLeft, null);
});

Deno.test("move: the retraction is whatever the caller and the source agreed", async () => {
  // This source knows nothing of null payloads. Its agreement is in the
  // URI: an output sent to retract://space/… withdraws mem://space/….
  const from = node({ [`${P}/a`]: "1", [`${P}/b`]: "2" });
  const receive = from.receive.bind(from);
  const seen: string[] = [];
  from.receive = (outputs: Out[]) => {
    for (const [uri] of outputs) {
      seen.push(uri);
      if (uri.startsWith("retract://")) {
        from.held.delete(uri.replace(/^retract:/, "mem:"));
      }
    }
    return receive(
      outputs.filter(([uri, p]) => !uri.startsWith("retract://") && p !== null),
    ).then(() => outputs.map(() => ({ accepted: true })));
  };
  const report: any = await copyPrefix(from, node(), P, {
    retract: {
      from: (uri: string): Out => [
        uri.replace(/^mem:/, "retract:"),
        enc("moved"),
      ],
    },
  });
  assertEquals([report.moved, report.retracted], [2, 2]);
  assertEquals(from.held.size, 0);
  assertEquals(seen, ["retract://space/a", "retract://space/b"]);
});

Deno.test("move: retracts nothing when both ends are one store", async () => {
  const one = node({ [`${P}/a`]: "1", [`${P}/b`]: "2" });
  const report: any = await copyPrefix(one, one, P, { retract: bothByNull });
  assertEquals(report.retracted, 0);
  assertEquals(typeof report.retractRefused, "string");
  assertEquals([...one.held.keys()].sort(), [`${P}/a`, `${P}/b`]); // intact
});

Deno.test("move: an output that changed after it was copied is kept", async () => {
  const from = node({ [`${P}/a`]: "1", [`${P}/b`]: "2" });
  const to = node();
  // Change `a` on the source once the copy has read it: on the first read
  // of the retraction phase (it reads [a, b] again before retracting).
  let reads = 0;
  from.onRead = (uris) => {
    if (uris.length === 2 && !uris[0].includes("?") && ++reads === 2) {
      from.held.set(`${P}/a`, enc("changed"));
    }
  };
  const report: any = await copyPrefix(from, to, P, { retract: bothByNull });
  assertEquals(report.moved, 2);
  assertEquals(report.retracted, 1);
  assertEquals(new TextDecoder().decode(from.held.get(`${P}/a`)), "changed");
  assertEquals(from.held.has(`${P}/b`), false);
  assertEquals(report.remaining, 1);
});

Deno.test("move: without an agreement nothing is retracted", async () => {
  const from = node({ [`${P}/a`]: "1" });
  const to = node();
  const report: any = await copyPrefix(from, to, P);
  assertEquals([report.moved, report.retracted, report.retractRefused], [
    1,
    0,
    null,
  ]);
  assertEquals(from.held.size, 1);
  // No retraction asked, so no check mark was ever written.
  assertEquals([...to.held.keys()], [`${P}/a`]);
});

Deno.test("move: a source that keeps serving an output is reported, not trusted", async () => {
  const from = node({ [`${P}/a`]: "1" });
  const receive = from.receive.bind(from);
  // This source answers accepted to a retraction and goes on serving.
  from.receive = (outputs: Out[]) =>
    receive(outputs.filter(([, p]) => p !== null)).then(() =>
      outputs.map(() => ({ accepted: true }))
    );
  const report: any = await copyPrefix(from, node(), P, {
    retract: bothByNull,
  });
  assertEquals([report.moved, report.retracted], [1, 0]);
  assertEquals(report.rows[0].kept, "the source still serves it");
});

Deno.test("move: without the destination's agreement the check mark stays, and the report says so", async () => {
  const from = node({ [`${P}/a`]: "1" });
  const to = node();
  const report: any = await copyPrefix(from, to, P, {
    retract: { from: byNull },
  });
  assertEquals([report.moved, report.retracted], [1, 1]);
  assertEquals(report.markLeft?.startsWith(`${P}/.move-check-`), true);
  assertEquals(to.held.has(report.markLeft), true);
});
