/**
 * @module
 * `mcpJsonOverBytes` — an MCP codec for a node that stores bytes and a
 * caller that speaks JSON.
 *
 * Every `b3nd-free` image is a bytes node: each payload is stored as
 * opaque bytes, and applications encode at their own edge. An assistant
 * calling `b3nd_read` and `b3nd_receive` has no edge of its own; it sends
 * and expects JSON. With `mcpTextJsonStringify` the two do not meet:
 * stored bytes reach the assistant as `{"0":123,"1":34,…}`, and a JSON
 * payload it writes never becomes bytes.
 *
 * This codec is that edge, placed in the transport:
 *
 *   on `b3nd_receive`  a JSON payload is encoded to its UTF-8 JSON bytes;
 *                      `{ "$bytes": "<base64>" }` becomes those bytes;
 *                      `null` stays `null`: it is handed on as it came,
 *                      and what a node makes of it is that node's
 *                      agreement with its callers
 *   on `b3nd_read`     bytes that hold JSON come back as that JSON;
 *                      other bytes come back as `{ "$bytes": "<base64>" }`;
 *                      a miss stays `null`; listings are walked, so a
 *                      full-format listing is readable too
 *
 * Everything else is `mcpTextJsonStringify` unchanged: one text block of
 * `JSON.stringify(..., null, 2)`.
 *
 * What it gives up: byte identity. `{ "a": 1 }` stored with spaces comes
 * back as the value `{"a":1}`. A caller that needs the exact bytes uses
 * `mcpResourcePerSlot`.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { McpBatchCodec } from "../../mcp/codec.ts";
import { base64FromBytes, bytesFromBase64 } from "../base64.ts";
import { materializeStreams } from "../materialize.ts";
import { defaultScheduler, type Scheduler } from "../scheduler.ts";
import { mcpTextJsonStringify } from "./text-json-stringify.ts";

export interface McpJsonOverBytesOptions {
  /** Fan-out scheduler for per-slot stream materialization. Defaults to `Promise.all`. */
  scheduler?: Scheduler;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** The `{ "$bytes": "<base64>" }` tag shared with the NDJSON codec. */
function isBytesTag(v: unknown): v is { $bytes: string } {
  return typeof v === "object" && v !== null && !Array.isArray(v) &&
    typeof (v as { $bytes?: unknown }).$bytes === "string" &&
    Object.keys(v).length === 1;
}

/** What the caller sent → what the node is handed. An explicit null is not encoded. */
function toStored(payload: unknown): unknown {
  if (payload === null) return null;
  if (payload instanceof Uint8Array) return payload;
  if (isBytesTag(payload)) return bytesFromBase64(payload.$bytes);
  return encoder.encode(JSON.stringify(payload));
}

/** What the node holds → what the caller can read. Walks listings. */
function toReadable(payload: unknown): unknown {
  if (payload instanceof Uint8Array) {
    try {
      return JSON.parse(decoder.decode(payload));
    } catch {
      return { $bytes: base64FromBytes(payload) };
    }
  }
  if (Array.isArray(payload)) return payload.map(toReadable);
  return payload;
}

export function mcpJsonOverBytes(
  opts: McpJsonOverBytesOptions = {},
): McpBatchCodec {
  const scheduler = opts.scheduler ?? defaultScheduler;
  const base = mcpTextJsonStringify({ scheduler });

  return {
    ...base,

    async encodeRead(outputs, ctx) {
      const concrete = await materializeStreams(outputs, scheduler, ctx.signal);
      return base.encodeRead(
        concrete.map(([uri, payload]): Output => [uri, toReadable(payload)]),
        ctx,
      );
    },

    async encodeReadResource(output, resourceUri, ctx) {
      const [[uri, payload]] = await materializeStreams(
        [output],
        scheduler,
        ctx.signal,
      );
      return base.encodeReadResource(
        [uri, toReadable(payload)],
        resourceUri,
        ctx,
      );
    },

    decodeReceiveArgs(args) {
      return base.decodeReceiveArgs(args).map((message, i): Output => {
        // A message with no payload must not read as "payload: null": the
        // b3nd-save stores stop serving a URI on null. Nothing upstream
        // enforces the tool schema, so the shape is checked here.
        const tuple = message as unknown;
        if (
          !Array.isArray(tuple) || tuple.length !== 2 ||
          typeof tuple[0] !== "string" || tuple[0] === "" ||
          tuple[1] === undefined
        ) {
          throw new TypeError(
            `mcpJsonOverBytes.decodeReceiveArgs: message ${i} must be [uri, payload]`,
          );
        }
        return [tuple[0], toStored(tuple[1])];
      });
    },

    /**
     * Client: JSON values stay JSON (the far side spoke JSON); a
     * `{ "$bytes" }` tag is revived to `Uint8Array`.
     */
    decodeReadResponse(content) {
      return base.decodeReadResponse(content).map((
        [uri, payload],
      ): Output => [
        uri,
        isBytesTag(payload) ? bytesFromBase64(payload.$bytes) : payload,
      ]);
    },
  };
}
