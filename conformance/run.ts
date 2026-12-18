/**
 * Black-box conformance runner for the b3nd HTTP binding.
 *
 *   deno run --allow-net conformance/run.ts <node-url> [--prefix <uri>] [--json]
 *
 * It knows nothing about how the node is built. It speaks to it only
 * through `./pin.js` (a client written from `docs/http-binding.md`, with no
 * b3nd imports) and a few raw `fetch` calls for the error cases.
 *
 * Three kinds of check:
 *
 *   must     the binding document says MUST. A failure exits 1.
 *   profile  the shared listing grammar of the b3nd-save stores. Skipped
 *            when the node does not advertise it in `status().fns`.
 *   gap      something the document lists as a known gap. Reported as
 *            `open` while it reproduces and `closed` once it does not, so
 *            the document and the code cannot drift apart silently.
 *
 * The runner writes only under `<prefix>/<random run id>/`. The default
 * prefix is `mutable://open/b3nd-conformance`. It cannot clean up after
 * itself: the default codec has no way to send a delete (gap 2).
 */

// deno-lint-ignore-file no-explicit-any
import { encodeUrlList, fromBytes, httpPin, toBytes } from "./pin.js";

type Kind = "must" | "profile" | "gap";
type Outcome = "pass" | "fail" | "skip" | "open" | "closed";
interface Row {
  kind: Kind;
  name: string;
  outcome: Outcome;
  detail: string;
}

const args = [...Deno.args];
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const asJson = args.includes("--json");
if (asJson) args.splice(args.indexOf("--json"), 1);
const prefixArg = flag("--prefix");
const base = args[0]?.replace(/\/+$/, "");
if (!base) {
  console.error(
    "usage: deno run --allow-net conformance/run.ts <node-url> [--prefix <uri>] [--json]",
  );
  Deno.exit(2);
}

const runId = crypto.randomUUID().slice(0, 8);
const root = `${
  (prefixArg ?? "mutable://open/b3nd-conformance").replace(/\/+$/, "")
}/${runId}`;
const pin = httpPin(base);
const rows: Row[] = [];
const sameBytes = (a: unknown, b: Uint8Array) =>
  a instanceof Uint8Array && a.length === b.length &&
  a.every((x, i) => x === b[i]);
const raw = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init);
const brief = (v: unknown) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 110 ? s.slice(0, 107) + "..." : s;
};

/** A check returns a detail string on success and throws on failure. */
async function must(name: string, fn: () => Promise<string>) {
  await record("must", name, fn);
}
async function mustIf(
  name: string,
  on: boolean,
  why: string,
  fn: () => Promise<string>,
) {
  if (!on) {
    rows.push({ kind: "must", name, outcome: "skip", detail: why });
    return;
  }
  await record("must", name, fn);
}
async function profile(name: string, on: boolean, fn: () => Promise<string>) {
  if (!on) {
    rows.push({
      kind: "profile",
      name,
      outcome: "skip",
      detail: "not advertised in status().fns",
    });
    return;
  }
  await record("profile", name, fn);
}
/** A gap check returns `true` when the gap still reproduces. */
async function gap(name: string, fn: () => Promise<[boolean, string]>) {
  try {
    const [stillOpen, detail] = await fn();
    rows.push({
      kind: "gap",
      name,
      outcome: stillOpen ? "open" : "closed",
      detail,
    });
  } catch (e) {
    rows.push({
      kind: "gap",
      name,
      outcome: "open",
      detail: `could not check: ${brief((e as Error).message)}`,
    });
  }
}
async function record(kind: Kind, name: string, fn: () => Promise<string>) {
  try {
    rows.push({ kind, name, outcome: "pass", detail: await fn() });
  } catch (e) {
    rows.push({
      kind,
      name,
      outcome: "fail",
      detail: brief((e as Error).message),
    });
  }
}
function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

// ── status ──────────────────────────────────────────────────────────

let fns: string[] = [];
let status: any = {};

await must("status answers JSON with a known status value", async () => {
  const res = await raw("/api/v1/status");
  expect(
    res.status === 200 || res.status === 503,
    `HTTP ${res.status}, expected 200 or 503`,
  );
  status = await res.json();
  expect(
    ["healthy", "degraded", "unhealthy"].includes(status.status),
    `status field is ${brief(status.status)}`,
  );
  expect(
    (status.status === "healthy") === (res.status === 200),
    `HTTP ${res.status} does not match status "${status.status}"`,
  );
  fns = Array.isArray(status.fns) ? status.fns : [];
  return `${status.status}; fns ${brief(fns)}`;
});

// ── receive and read ────────────────────────────────────────────────

const A = `${root}/notes/a`;
const B = `${root}/notes/b`;
const DEEP = `${root}/notes/deep/c`;
const EMPTY = `${root}/empty`;
const ALL = `${root}/every-byte`;
const MISSING = `${root}/never-written`;
const everyByte = Uint8Array.from({ length: 256 }, (_, i) => i);

await must("receive returns one result per output, in order", async () => {
  const results = await pin.receive([
    [A, toBytes({ n: 1 })],
    [B, toBytes({ n: 2 })],
    [DEEP, toBytes({ n: 3 })],
    [EMPTY, new Uint8Array(0)],
    [ALL, everyByte],
  ]);
  expect(Array.isArray(results), `body is ${brief(results)}`);
  expect(results.length === 5, `${results.length} results for 5 outputs`);
  expect(
    results.every((r: any) => typeof r?.accepted === "boolean"),
    `a result lacks a boolean "accepted": ${brief(results)}`,
  );
  expect(
    results.every((r: any) => r.accepted),
    `the node refused writes under ${root}: ${
      brief(results)
    }. Pass --prefix with a URI prefix it accepts.`,
  );
  return "5 outputs accepted";
});

await must(
  "read returns one slot per locator, in order, echoing it",
  async () => {
    const outs = await pin.read([B, MISSING, A]);
    expect(outs.length === 3, `${outs.length} slots for 3 locators`);
    expect(
      outs[0][0] === B && outs[1][0] === MISSING && outs[2][0] === A,
      `slots out of order or not echoing: ${brief(outs.map((o: any) => o[0]))}`,
    );
    expect(fromBytes(outs[0][1])?.n === 2, "first slot is not the value of B");
    expect(fromBytes(outs[2][1])?.n === 1, "third slot is not the value of A");
    return "3 slots, order and echo hold";
  },
);

await must("bytes round-trip untouched, all 256 values", async () => {
  const [[, payload]] = await pin.read([ALL]);
  expect(
    sameBytes(payload, everyByte),
    `got ${brief(payload instanceof Uint8Array ? payload.length : payload)}`,
  );
  return "256 bytes identical";
});

await must("a stored empty payload is empty bytes, not a miss", async () => {
  const [[, payload]] = await pin.read([EMPTY]);
  expect(
    payload instanceof Uint8Array && payload.length === 0,
    `got ${brief(payload)}`,
  );
  return "zero-length bytes";
});

await must("a miss is null", async () => {
  const [[, payload]] = await pin.read([MISSING]);
  expect(payload === null, `got ${brief(payload)}`);
  return "null";
});

await must("a second receive to the same URI replaces the value", async () => {
  await pin.receive([[A, toBytes({ n: 10 })]]);
  const [[, payload]] = await pin.read([A]);
  expect(fromBytes(payload)?.n === 10, `got ${brief(fromBytes(payload))}`);
  return "value replaced";
});

// ── observe ─────────────────────────────────────────────────────────

// A node may decline an operation. It then leaves it out of
// `status().resources`, and the check is skipped, not failed.
const observes = !status.resources ||
  (Array.isArray(status.resources.observe) &&
    status.resources.observe.length > 0);

await mustIf(
  "observe delivers matching URIs and only those",
  observes,
  "node lists no observe resources in status()",
  async () => {
    const inside = `${root}/live/x`;
    const outside = `${root}-other/live/x`;
    const ac = new AbortController();
    const seen: string[] = [];
    const done = (async () => {
      for await (const uris of pin.observe([`${root}/live/**`], ac.signal)) {
        seen.push(...uris);
        if (seen.includes(inside)) break;
      }
    })();
    await new Promise((r) => setTimeout(r, 400));
    await pin.receive([[outside, toBytes(1)]]);
    await pin.receive([[inside, toBytes(1)]]);
    const timeout = new Promise((r) => setTimeout(r, 5000));
    await Promise.race([done, timeout]);
    ac.abort();
    await Promise.race([
      done.catch(() => {}),
      new Promise((r) => setTimeout(r, 1000)),
    ]);
    expect(seen.includes(inside), `no frame for ${inside} within 5s`);
    expect(
      !seen.includes(outside),
      `received ${outside}, which was not subscribed`,
    );
    return "frame arrived; the unsubscribed URI did not";
  },
);

// ── wire failures ───────────────────────────────────────────────────

await must("a missing or malformed ?u= is 400", async () => {
  const none = await raw("/api/v1/read", { method: "POST" });
  await none.body?.cancel();
  const bad = await raw("/api/v1/read?u=!!!", { method: "POST" });
  await bad.body?.cancel();
  expect(none.status === 400, `missing u → HTTP ${none.status}`);
  expect(bad.status === 400, `malformed u → HTTP ${bad.status}`);
  return "400 and 400";
});

await must(
  "a payload count that does not match the URI count is 400",
  async () => {
    const u = encodeUrlList([`${root}/mismatch/1`, `${root}/mismatch/2`]);
    const res = await raw(`/api/v1/receive?u=${u}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array([0, 0, 0, 1, 65]),
    });
    await res.body?.cancel();
    expect(res.status === 400, `HTTP ${res.status}`);
    return "400";
  },
);

await must("the wrong method is 405 with an Allow header", async () => {
  const res = await raw(`/api/v1/read?u=${encodeUrlList([A])}`);
  await res.body?.cancel();
  expect(res.status === 405, `HTTP ${res.status}`);
  expect(
    (res.headers.get("allow") ?? "").includes("POST"),
    `Allow is ${brief(res.headers.get("allow"))}`,
  );
  return `405, Allow: ${res.headers.get("allow")}`;
});

await must("an unknown route is 404", async () => {
  const res = await raw("/api/v1/no-such-route");
  await res.body?.cancel();
  expect(res.status === 404, `HTTP ${res.status}`);
  return "404";
});

// ── profile: the b3nd-save listing grammar ──────────────────────────

const hasFind = fns.includes("find");
const hasLs = fns.includes("ls");

await profile(
  "?fn=find&format=uris lists everything under a prefix",
  hasFind,
  async () => {
    const [[, uris]] = await pin.read([`${root}/notes?fn=find&format=uris`]);
    expect(Array.isArray(uris), `got ${brief(uris)}`);
    for (const u of [A, B, DEEP]) {
      expect(
        (uris as string[]).includes(u),
        `${u} missing from ${brief(uris)}`,
      );
    }
    return `${(uris as string[]).length} URIs, nested one included`;
  },
);

await profile(
  "?fn=ls&format=uris lists direct children only",
  hasLs,
  async () => {
    const [[, uris]] = await pin.read([`${root}/notes/?fn=ls&format=uris`]);
    expect(Array.isArray(uris), `got ${brief(uris)}`);
    expect((uris as string[]).includes(A), `${A} missing`);
    expect(
      !(uris as string[]).includes(DEEP),
      `${DEEP} listed, but it is nested`,
    );
    return `${(uris as string[]).length} URIs, nested one excluded`;
  },
);

await profile(
  "a listing sees a write made after the prefix was listed empty",
  hasFind,
  async () => {
    // A store whose listings lag its writes passes every other check and
    // still breaks a move: the listing a copy starts from comes back
    // empty. Listing first is what exposes it, because that is when such a
    // store caches "nothing here".
    const prefix = `${root}/late`;
    const [[, before]] = await pin.read([`${prefix}/?fn=find&format=uris`]);
    expect(
      Array.isArray(before) && before.length === 0,
      `expected [] before the write, got ${brief(before)}`,
    );
    await pin.receive([[`${prefix}/1`, toBytes(1)]]);
    const [[, after]] = await pin.read([`${prefix}/?fn=find&format=uris`]);
    expect(
      Array.isArray(after) && (after as string[]).includes(`${prefix}/1`),
      `the listing still answers ${brief(after)} after an accepted write`,
    );
    return "listed empty, wrote, listed again: the write is there";
  },
);

await profile(
  "a wildcard without fn= is refused",
  hasLs || hasFind,
  async () => {
    const res = await raw(
      `/api/v1/read?u=${encodeUrlList([`${root}/notes/*`])}`,
      {
        method: "POST",
      },
    );
    await res.body?.cancel();
    expect(!res.ok, `HTTP ${res.status}, expected a refusal`);
    return `HTTP ${res.status}`;
  },
);

// ── gaps listed in docs/http-binding.md, section 9 ──────────────────

await gap("1. status names the wire codec or protocol version", () => {
  const keys = Object.keys(status).filter((k) =>
    /codec|wire|protocol|version/i.test(k)
  );
  return Promise.resolve([
    keys.length === 0,
    keys.length ? `status carries ${brief(keys)}` : "no such field in status()",
  ]);
});

await gap("2. a delete can be sent", async () => {
  // The bytes-list body has no way to say "no payload". The frame body
  // (binding, section 4) does: a null payload, which the stores delete on.
  const uri = `${root}/delete-me`;
  await pin.receive([[uri, toBytes("x")]]);
  try {
    const [result] = await pin.receive([[uri, null]]);
    const [[, payload]] = await pin.read([uri]);
    const deleted = result?.accepted === true && payload === null;
    return [
      !deleted,
      deleted
        ? "a null payload in a frame body removed the output"
        : `answered ${brief(result)}; the output then read ${brief(payload)}`,
    ];
  } catch (e) {
    return [true, `the frame body was refused: ${brief((e as Error).message)}`];
  }
});

await gap("3. full-format listings keep byte payloads intact", async () => {
  if (!hasLs) return [true, "node does not advertise ls"];
  const [[, listing]] = await pin.read([`${root}/notes?fn=ls`]);
  const first = Array.isArray(listing) ? (listing as any[])[0] : undefined;
  const nested = Array.isArray(first) ? first[1] : undefined;
  const mangled = nested !== null && typeof nested === "object" &&
    !(nested instanceof Uint8Array) && "0" in nested;
  return [
    mangled,
    mangled
      ? `nested payload arrives as ${brief(nested)}`
      : `nested payload is ${brief(nested)}`,
  ];
});

await gap("4. ?fn=count answers a number", async () => {
  if (!fns.includes("count")) return [true, "node does not advertise count"];
  const [[, n]] = await pin.read([`${root}/notes?fn=count`]);
  return [typeof n !== "number", `answered ${brief(n)}`];
});

await gap("6. a grammar error is a 4xx, not a 500", async () => {
  const res = await raw(
    `/api/v1/read?u=${encodeUrlList([`${root}/notes/*`])}`,
    {
      method: "POST",
    },
  );
  const text = await res.text();
  return [res.status >= 500, `HTTP ${res.status}: ${brief(text)}`];
});

await gap("9. find stops at the path boundary of its prefix", async () => {
  if (!hasFind) return [true, "node does not advertise find"];
  const mine = `${root}/alice/1`;
  const neighbour = `${root}/alice2/1`;
  await pin.receive([[mine, toBytes(1)], [neighbour, toBytes(2)]]);
  const [[, uris]] = await pin.read([`${root}/alice?fn=find&format=uris`]);
  const leaked = Array.isArray(uris) && (uris as string[]).includes(neighbour);
  return [
    leaked,
    leaked
      ? "find on .../alice also returned .../alice2/1"
      : "find on .../alice returned only what is under .../alice/",
  ];
});

await gap(
  "11. ls answers the same with and without a trailing slash",
  async () => {
    if (!hasLs) return [true, "node does not advertise ls"];
    const [[, bare]] = await pin.read([`${root}/notes?fn=ls&format=uris`]);
    const [[, slashed]] = await pin.read([`${root}/notes/?fn=ls&format=uris`]);
    const same = JSON.stringify(bare) === JSON.stringify(slashed);
    return [
      !same,
      same
        ? `both forms list ${Array.isArray(bare) ? bare.length : brief(bare)}`
        : `without the slash: ${brief(bare)}; with it: ${
          Array.isArray(slashed) ? `${slashed.length} URIs` : brief(slashed)
        }`,
    ];
  },
);

await gap("12. a listing works when its prefix is long", async () => {
  if (!hasFind) return [true, "node does not advertise find"];
  const long = `${root}/${"a-long-segment-name-".repeat(4)}end`;
  await pin.receive([[`${long}/1`, toBytes(1)]]);
  try {
    const [[, uris]] = await pin.read([`${long}/?fn=find&format=uris`]);
    const ok = Array.isArray(uris) && (uris as string[]).includes(`${long}/1`);
    return [
      !ok,
      ok
        ? `listed under a ${long.length}-byte prefix`
        : `answered ${brief(uris)}`,
    ];
  } catch (e) {
    return [true, `${long.length}-byte prefix: ${brief((e as Error).message)}`];
  }
});

await gap(
  "13. a listing prefix is matched exactly, case included",
  async () => {
    if (!hasFind) return [true, "node does not advertise find"];
    await pin.receive([
      [`${root}/Case/1`, toBytes(1)],
      [`${root}/case/1`, toBytes(2)],
    ]);
    try {
      const [[, uris]] = await pin.read([`${root}/Case/?fn=find&format=uris`]);
      const listed = Array.isArray(uris) ? (uris as string[]) : [];
      const leaked = listed.filter((uri) => !uri.startsWith(`${root}/Case/`));
      const ok = listed.includes(`${root}/Case/1`) && leaked.length === 0;
      return [
        !ok,
        ok
          ? "…/Case/ lists only what is under …/Case/"
          : leaked.length > 0
          ? `…/Case/ also listed ${brief(leaked)}`
          : `answered ${brief(uris)}`,
      ];
    } catch (e) {
      return [true, brief((e as Error).message)];
    }
  },
);

// ── report ──────────────────────────────────────────────────────────

const count = (kind: Kind, outcome: Outcome) =>
  rows.filter((r) => r.kind === kind && r.outcome === outcome).length;
const total = (kind: Kind) => rows.filter((r) => r.kind === kind).length;
const summary = {
  node: base,
  prefix: root,
  must: {
    pass: count("must", "pass"),
    skipped: count("must", "skip"),
    total: total("must"),
  },
  profile: {
    pass: count("profile", "pass"),
    skipped: count("profile", "skip"),
    total: total("profile"),
  },
  gaps: { open: count("gap", "open"), closed: count("gap", "closed") },
};

if (asJson) {
  console.log(JSON.stringify({ summary, rows }, null, 2));
} else {
  console.log(`b3nd HTTP binding, draft 0 — ${base}`);
  console.log(`wrote under ${root}\n`);
  for (const r of rows) {
    console.log(
      `${r.outcome.toUpperCase().padEnd(6)} ${r.kind.padEnd(7)} ${r.name}\n` +
        `                 ${r.detail}`,
    );
  }
  console.log(
    `\nmust ${summary.must.pass}/${summary.must.total - summary.must.skipped}` +
      (summary.must.skipped ? ` (${summary.must.skipped} skipped)` : "") +
      ` · profile ${summary.profile.pass}/${
        summary.profile.total - summary.profile.skipped
      }` +
      (summary.profile.skipped ? ` (${summary.profile.skipped} skipped)` : "") +
      ` · gaps ${summary.gaps.open} open, ${summary.gaps.closed} closed`,
  );
}

Deno.exit(count("must", "fail") + count("profile", "fail") > 0 ? 1 : 0);
