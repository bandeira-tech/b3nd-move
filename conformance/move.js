// move.js — copy everything under a prefix from one node to another.
//
// No dependencies beyond a client with the four operations (./pin.js or
// anything shaped like it). This is the whole of "leaving": list, read,
// receive, read back, compare. Neither node has to know about the other,
// and neither has to be the same software.
//
// By default it copies. The protocol has no delete: a sender cannot make a
// node forget, or check that it has. What two parties can do is agree on an
// output that means "stop serving this", and that agreement differs from
// node to node (a null payload in process, a URI under another scheme, a
// payload both sides read as void). So the caller says how it is spelled:
//
//   retract: {
//     from: (uri) => [uri2, payload],   // the agreement with the source
//     to:   (uri) => [uri2, payload],   // optional, with the destination
//   }
//
// With `retract.from` this sends one retraction for each output that
// arrived intact, then reads it back. A miss on that read is all a mover
// can see; whether the bytes are gone is the source's word.

const same = (a, b) =>
  a instanceof Uint8Array && b instanceof Uint8Array &&
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Are `from` and `to` the same store? Writes a mark to `to` and looks for
 * it on `from`. Answers `{ reason, markLeft }`: `reason` is why nothing may
 * be retracted, or null when the two are distinct (if the check itself
 * cannot be made, that is a reason too); `markLeft` is the mark's URI when
 * it is still served by the destination afterwards, so the caller can say
 * so. Taking it back needs the destination's own agreement (`retractTo`).
 */
async function sameStore(from, to, root, retractTo) {
  const mark = `${root}/.move-check-${crypto.randomUUID()}`;
  let written = false;
  let reason;
  try {
    const [answer] = await to.receive([[
      mark,
      new TextEncoder().encode("move check"),
    ]]);
    if (!answer?.accepted) {
      return { reason: "could not check that the two nodes are distinct" };
    }
    written = true;
    const [[, seen]] = await from.read([mark]);
    reason = seen === null
      ? null
      : "the source and the destination are the same store";
  } catch (e) {
    reason = `could not check that the two nodes are distinct: ${
      e?.message ?? e
    }`;
  }
  // Take the mark back off the destination, if we were told how, and look
  // whether it went.
  let markLeft;
  if (written) {
    markLeft = mark;
    if (retractTo) {
      try {
        await to.receive([retractTo(mark)]);
        const [[, still]] = await to.read([mark]);
        if (still === null) markLeft = undefined;
      } catch {
        // it stays; the report says so
      }
    }
  }
  return { reason, markLeft };
}

/**
 * @param from   node to copy out of: { read }
 * @param to     node to copy into:   { receive, read }
 * @param prefix URI prefix, e.g. "mutable://open/notes/alice"
 * @param opts   { batch?: number, onProgress?: (row) => void,
 *                 retract?: { from: (uri) => Output, to?: (uri) => Output } }
 * @returns { prefix, total, moved, failed, retracted, retractRefused, markLeft,
 *            remaining, rows: [{ uri, bytes, ok, error?, retracted?, kept? }] }
 */
export async function copyPrefix(from, to, prefix, opts = {}) {
  const batch = opts.batch ?? 32;
  const root = prefix.replace(/\/+$/, "");

  // 1. What is there. Always ask for URIs only and read each one: a
  //    full-format listing corrupts byte payloads on the default codec.
  // The trailing slash matters: on the b3nd-save stores `find` matches
  // by string prefix, so ".../alice" would also return ".../alice2/...".
  const [[, listed]] = await from.read([`${root}/?fn=find&format=uris`]);
  if (!Array.isArray(listed)) {
    throw new Error(`source did not answer a listing for ${root}`);
  }
  const uris = listed.filter((u) => typeof u === "string").sort();
  const rows = [];
  // uri → the bytes that arrived intact, kept for the retraction phase
  const copied = new Map();

  for (let i = 0; i < uris.length; i += batch) {
    const slice = uris.slice(i, i + batch);

    // 2. Read from the source.
    const outputs = await from.read(slice);
    const present = [];
    for (const [uri, payload] of outputs) {
      if (payload instanceof Uint8Array) present.push([uri, payload]);
      else {rows.push({
          uri,
          bytes: 0,
          ok: false,
          error: "source no longer has it",
        });}
    }
    if (present.length === 0) continue;

    // 3. Hand to the destination. Each output gets its own answer.
    const results = await to.receive(present);

    // 4. Read back from the destination and compare byte for byte. An
    //    `accepted: true` is not treated as proof that it was stored.
    const accepted = present.filter((_, j) => results[j]?.accepted);
    const back = accepted.length
      ? await to.read(accepted.map(([uri]) => uri))
      : [];
    const stored = new Map(back);

    present.forEach(([uri, payload], j) => {
      const row = { uri, bytes: payload.length, ok: false };
      if (!results[j]?.accepted) {
        row.error = results[j]?.error ?? "destination refused it";
      } else if (!same(stored.get(uri), payload)) {
        row.error = "destination accepted it but did not return the same bytes";
      } else {
        row.ok = true;
        copied.set(uri, payload);
      }
      rows.push(row);
      opts.onProgress?.(row);
    });
  }

  const moved = rows.filter((r) => r.ok).length;

  // 5. Only when told how: ask the source to stop serving what arrived
  //    intact. This is the step that can lose data, so it refuses unless
  //    three things hold.
  //
  //    a. The two nodes are not one store. A copy onto itself verifies
  //       byte for byte, and retracting from "the source" would then
  //       retract the only copy. A mark written to the destination must
  //       NOT be readable from the source.
  //    b. The source still holds exactly the bytes that were copied, as of
  //       a read made just before the retraction. An output that changed
  //       after it was copied was never copied, and is left alone.
  //    c. The retraction is confirmed by reading the URI back as a miss.
  //
  //    What this cannot give: nothing in the protocol makes a retraction
  //    conditional, so a write that lands between that last read and the
  //    retraction is lost, and (a) trusts the source to answer a read
  //    truthfully and at once. Move a prefix nobody else is writing to.
  let retracted = 0;
  let retractRefused = null;
  let markLeft = null;
  const retractFrom = opts.retract?.from;
  if (retractFrom) {
    const check = await sameStore(from, to, root, opts.retract.to);
    retractRefused = check.reason;
    markLeft = check.markLeft ?? null;
    if (!retractRefused) {
      const arrived = rows.filter((r) => r.ok);
      for (let i = 0; i < arrived.length; i += batch) {
        const slice = arrived.slice(i, i + batch);
        try {
          const now = new Map(await from.read(slice.map((r) => r.uri)));
          const unchanged = slice.filter((r) =>
            same(now.get(r.uri), copied.get(r.uri))
          );
          for (const row of slice) {
            if (!unchanged.includes(row)) {
              row.kept = "changed on the source after it was copied";
            }
          }
          if (unchanged.length === 0) continue;
          const results = await from.receive(
            unchanged.map((r) => retractFrom(r.uri)),
          );
          const gone = new Map(await from.read(unchanged.map((r) => r.uri)));
          unchanged.forEach((row, j) => {
            row.retracted = results[j]?.accepted === true &&
              gone.get(row.uri) === null;
            if (row.retracted) retracted++;
            else {
              row.kept = results[j]?.error ??
                "the source still serves it";
            }
          });
        } catch (e) {
          for (const row of slice) row.kept ??= String(e?.message ?? e);
        }
      }
    }
  }

  // 6. What the source lists now. A node may cap a listing, so "everything
  //    listed was moved" is not "everything was moved": after a retraction,
  //    anything still listed was not part of this move.
  let remaining = null;
  try {
    const [[, left]] = await from.read([`${root}/?fn=find&format=uris`]);
    if (Array.isArray(left)) remaining = left.length;
  } catch {
    // the source would not list again; leave it unknown
  }

  return {
    prefix: root,
    total: uris.length,
    moved,
    failed: rows.length - moved,
    retracted,
    retractRefused,
    markLeft,
    remaining,
    rows,
  };
}
