// move.js — copy everything under a prefix from one node to another.
//
// No dependencies beyond a client with the four operations (./pin.js or
// anything shaped like it). This is the whole of "leaving": list, read,
// receive, read back, compare. Neither node has to know about the other,
// and neither has to be the same software.
//
// By default it copies. With `deleteSource` it then removes from the
// source what arrived intact, which makes it a move. That needs a source
// that accepts the frame form of the receive body (docs/http-binding.md,
// section 4); a source that does not refuses, and keeps its copy.

const same = (a, b) =>
  a instanceof Uint8Array && b instanceof Uint8Array &&
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * @param from   node to copy out of: { read }
 * @param to     node to copy into:   { receive, read }
 * @param prefix URI prefix, e.g. "mutable://open/notes/alice"
 * @param opts   { batch?: number, deleteSource?: boolean, onProgress?: (row) => void }
 * @returns { prefix, total, moved, failed, removed, rows: [{ uri, bytes, ok, error?, removed? }] }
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
      }
      rows.push(row);
      opts.onProgress?.(row);
    });
  }

  const moved = rows.filter((r) => r.ok).length;

  // 5. Only on request, and only for what arrived intact: remove it from
  //    the source. Needs a source that takes the frame body (a delete is a
  //    null payload); one that does not refuses, and the copy stays.
  let removed = 0;
  if (opts.deleteSource && typeof from.receive === "function") {
    const arrived = rows.filter((r) => r.ok);
    for (let i = 0; i < arrived.length; i += batch) {
      const slice = arrived.slice(i, i + batch);
      try {
        const results = await from.receive(slice.map((r) => [r.uri, null]));
        const gone = new Map(await from.read(slice.map((r) => r.uri)));
        slice.forEach((row, j) => {
          row.removed = results[j]?.accepted === true &&
            gone.get(row.uri) === null;
          if (row.removed) removed++;
        });
      } catch (e) {
        for (const row of slice) row.removeError = String(e?.message ?? e);
      }
    }
  }

  return {
    prefix: root,
    total: uris.length,
    moved,
    failed: rows.length - moved,
    removed,
    rows,
  };
}
