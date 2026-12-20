/**
 * @module
 * What every transport shares about nested lists of outputs.
 *
 * A node answers a listing (`?fn=ls`, finds, templates, searches) with
 * one `Output` whose payload is a list of `[uri, payload]` rows, then a
 * cursor row such as `[cursorUri, { next }]`. Each transport carries a
 * slot's own bytes faithfully, but a row's bytes sit one level down and
 * used to cross as JSON (`{"0":123,…}`). Each transport now has a slot
 * kind for such a list, and they agree on three things, kept here:
 *
 *   - **which payloads nest:** `isOutputListWithBytes` — a list of
 *     `[uri, payload]` rows with at least one `Uint8Array` row payload.
 *     Lists without bytes keep today's wire bytes.
 *   - **how a reader asks:** a media range carrying `outputs-frame=2`
 *     ("I decode slot kinds up to 2"), parsed by `acceptsNestedListsIn`.
 *     HTTP and gRPC-HTTP send it in `Accept`; WebSocket in the read
 *     envelope's `accept` field. A reader that does not ask gets today's
 *     wire, byte for byte, since deployed readers do not know the kind.
 *   - **how deep:** one level. A row's own payload keeps its bytes; a
 *     `Uint8Array` deeper inside it stays JSON, as before.
 *
 * JSON transports (NDJSON, WebSocket) spell the list kind as
 * `{ "$rows": [[uri, payload], …] }`, the sibling of the existing
 * `{ "$bytes": "<base64>" }` tag; see `tagPayload` / `untagPayload`.
 */

import { base64FromBytes, bytesFromBase64 } from "./base64.ts";

export { isOutputListWithBytes } from "./outputs-frame.ts";
import { isOutputListWithBytes } from "./outputs-frame.ts";

/** The `outputs-frame` version that first carries nested lists. */
export const NESTED_LISTS_VERSION = 2;

/**
 * True when `accept` lists `mediaType` with an `outputs-frame` parameter
 * of 2 or more, and not at `q=0`. Anything else, including a missing
 * value or a bare wildcard, gets the shape every deployed reader reads.
 * Also reads a response `Content-Type`, which has no `q`.
 */
export function acceptsNestedListsIn(
  accept: string | null | undefined,
  mediaType: string,
): boolean {
  if (!accept) return false;
  const want = mediaType.toLowerCase();
  for (const range of accept.split(",")) {
    const [type, ...params] = range.split(";").map((s) => s.trim());
    if (type.toLowerCase() !== want) continue;
    let version = 0;
    let q = 1;
    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const value = param.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
      if (key === "outputs-frame") version = Number(value);
      if (key === "q") q = Number(value);
    }
    if (
      Number.isInteger(version) && version >= NESTED_LISTS_VERSION && q > 0
    ) return true;
  }
  return false;
}

/** `mediaType; outputs-frame=2` — the ask, or the answer's `Content-Type`. */
export function nestedListsMediaType(mediaType: string): string {
  return `${mediaType}; outputs-frame=${NESTED_LISTS_VERSION}`;
}

// ---------------------------------------------------------------------------
// JSON tags: `$bytes` and `$rows`
// ---------------------------------------------------------------------------

/** Shape options for the JSON tags. */
export interface TagOptions {
  /**
   * Spell a list of outputs carrying bytes as `{ "$rows": … }` (tag) or
   * read it back (untag). Set it only when the reader asked for nested
   * lists; without it the tags are today's, `$bytes` at the slot only.
   */
  nestedLists: boolean;
}

/**
 * Shape a slot payload for JSON. A `Uint8Array` becomes
 * `{ "$bytes": "<base64>" }`. With `nestedLists`, a list of outputs
 * carrying bytes becomes `{ "$rows": [[uri, payload], …] }` with each
 * row's own `Uint8Array` tagged the same way. Anything else passes
 * through.
 */
export function tagPayload(payload: unknown, opts: TagOptions): unknown {
  if (payload instanceof Uint8Array) return tagBytes(payload);
  if (opts.nestedLists && isOutputListWithBytes(payload)) {
    return {
      "$rows": payload.map(([uri, row]) => [
        uri,
        row instanceof Uint8Array ? tagBytes(row) : row,
      ]),
    };
  }
  return payload;
}

/**
 * Reverse `tagPayload`. `{ "$bytes": string }` (exactly that one key)
 * becomes a `Uint8Array`. With `nestedLists`, `{ "$rows": rows }`
 * (exactly that one key, every row a `[uri, payload]` pair) becomes the
 * list of rows, each row's `$bytes` reversed. Anything else, including a
 * `$rows` object when the reader did not ask, passes through.
 */
export function untagPayload(payload: unknown, opts: TagOptions): unknown {
  const bytes = untagBytes(payload);
  if (bytes !== payload) return bytes;
  if (!opts.nestedLists || !isSoleKey(payload, "$rows")) return payload;
  const rows = (payload as { "$rows": unknown })["$rows"];
  if (!isRowList(rows)) return payload;
  return rows.map(([uri, row]) => [uri, untagBytes(row)]);
}

function tagBytes(bytes: Uint8Array): { "$bytes": string } {
  return { "$bytes": base64FromBytes(bytes) };
}

function untagBytes(payload: unknown): unknown {
  if (
    isSoleKey(payload, "$bytes") &&
    typeof (payload as Record<string, unknown>)["$bytes"] === "string"
  ) {
    return bytesFromBase64((payload as { "$bytes": string })["$bytes"]);
  }
  return payload;
}

function isSoleKey(payload: unknown, key: string): boolean {
  return payload !== null && typeof payload === "object" &&
    !Array.isArray(payload) && Object.keys(payload).length === 1 &&
    Object.hasOwn(payload, key);
}

function isRowList(rows: unknown): rows is [string, unknown][] {
  if (!Array.isArray(rows)) return false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (
      !Array.isArray(row) || row.length !== 2 ||
      typeof row[0] !== "string" || row[0].length === 0
    ) return false;
  }
  return true;
}
