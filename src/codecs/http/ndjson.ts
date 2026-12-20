/**
 * @module
 * `httpNdjson` — streaming-friendly HTTP batch codec. One slot per NDJSON
 * line on the read response; receive body is paired URL-list-plus-NDJSON-
 * payloads.
 *
 * Wire shape:
 *   - **read response:** `application/x-ndjson`. Each line is a JSON object
 *     `{ "uri": "...", "payload": <value> }`. `Uint8Array` payloads are
 *     tagged as `{ "$bytes": "<base64>" }` before JSON.stringify so the
 *     lossy `{0:n,…}` numeric-index shape never appears on the wire; the
 *     decode side reverses the tag back to `Uint8Array`.
 *   - **nested lists:** a listing's payload is a list of `[uri, payload]`
 *     rows; JSON would turn each row's bytes into `{"0":123,…}`. When the
 *     read request carries `Accept: application/x-ndjson; outputs-frame=2`
 *     (which `HttpClient` sends for this codec), a list of outputs that
 *     holds bytes goes out as `{ "$rows": [[uri, payload], …] }` with each
 *     row's own bytes tagged `$bytes`, and the response's `Content-Type`
 *     carries the same `outputs-frame=2` parameter. The client reads
 *     `$rows` back only under that `Content-Type`. Without the ask the
 *     response is byte for byte what it was. Same rule and depth as
 *     `httpOutputsFrame`'s flag 2; see `../nested-lists.ts`.
 *   - **receive body:** same NDJSON format — one `{ uri, payload }` object
 *     per line.
 *
 * Stream payloads are materialized to `Uint8Array` before line-encoding.
 * NDJSON is line-oriented, not chunked — a `ReadableStream` can't be
 * represented as a single JSON value, so materialization is the correct
 * semantic choice at this layer.
 *
 * Materialization runs through a `Scheduler` (default `Promise.all`).
 * Hosts that need fan-out caps inject one at construction:
 * `httpNdjson({ scheduler: pLimitTo4 })`.
 *
 * The dispatcher's per-request `AbortSignal` flows into the stream pump
 * via `pipeTo({ signal })`, so an aborted request cancels stream
 * consumption at chunk boundaries.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { HttpBatchCodec } from "../../http/codec.ts";
import { defaultScheduler, type Scheduler } from "../scheduler.ts";
import { materializeStreams } from "../materialize.ts";
import {
  acceptsNestedListsIn,
  nestedListsMediaType,
  type TagOptions,
  tagPayload,
  untagPayload,
} from "../nested-lists.ts";

const MEDIA_TYPE = "application/x-ndjson";

/** The ask, and the `Content-Type` of an answer that honours it. */
const NESTED = nestedListsMediaType(MEDIA_TYPE);

export interface HttpNdjsonOptions {
  /** Fan-out scheduler for per-slot stream materialization. Defaults to `Promise.all`. */
  scheduler?: Scheduler;
}

export function httpNdjson(opts: HttpNdjsonOptions = {}): HttpBatchCodec {
  const scheduler = opts.scheduler ?? defaultScheduler;
  return {
    accept: NESTED,
    async encode(outputs, ctx): Promise<Response> {
      const concrete = await materializeStreams(outputs, scheduler, ctx.signal);
      const nestedLists = acceptsNestedListsIn(
        ctx.req.headers.get("Accept"),
        MEDIA_TYPE,
      );
      const enc = new TextEncoder();
      const lines = concrete
        .map(([uri, payload]) =>
          JSON.stringify({
            uri,
            payload: tagPayload(payload, { nestedLists }),
          }) +
          "\n"
        )
        .join("");
      return new Response(enc.encode(lines) as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": nestedLists ? NESTED : MEDIA_TYPE },
      });
    },

    async decode(req): Promise<Output[]> {
      const text = await req.text();
      return parseNdjson(text, { nestedLists: false });
    },

    async decodeReadResponse(res): Promise<Output[]> {
      // `$rows` is read back only when the server says it spelled lists
      // that way, so a genuine `{ "$rows": … }` payload from a server
      // that did not stays what it was.
      const nestedLists = acceptsNestedListsIn(
        res.headers.get("Content-Type"),
        MEDIA_TYPE,
      );
      const text = await res.text();
      return parseNdjson(text, { nestedLists });
    },
  };
}

// ---------------------------------------------------------------------------
// NDJSON parse
// ---------------------------------------------------------------------------

function parseNdjson(text: string, opts: TagOptions): Output[] {
  const out: Output[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const obj = JSON.parse(trimmed) as { uri: string; payload: unknown };
    out.push([obj.uri, untagPayload(obj.payload, opts)]);
  }
  return out;
}
