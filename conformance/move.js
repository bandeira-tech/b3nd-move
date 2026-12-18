// move.js — copy everything under a prefix from one node to another.
//
// No dependencies beyond a client with the four operations (./pin.js or
// anything shaped like it). This is the whole of "leaving": list, read,
// receive, read back, compare. Neither node has to know about the other,
// and neither has to be the same software.
//
// What it does not do: remove the outputs from the source. The default
// HTTP codec cannot send a delete (docs/http-binding.md, section 9, gap
// 2), so the source keeps its copy until its operator removes it.

const same = (a, b) =>
  a instanceof Uint8Array && b instanceof Uint8Array &&
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * @param from   node to copy out of: { read }
 * @param to     node to copy into:   { receive, read }
 * @param prefix URI prefix, e.g. "mutable://open/notes/alice"
 * @param opts   { batch?: number, onProgress?: (row) => void }
 * @returns { prefix, total, moved, failed, rows: [{ uri, bytes, ok, error? }] }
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
  return {
    prefix: root,
    total: uris.length,
    moved,
    failed: rows.length - moved,
    rows,
  };
}
