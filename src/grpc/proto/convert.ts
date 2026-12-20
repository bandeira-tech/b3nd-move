/**
 * @module
 * Converters between b3nd core types and proto wire types.
 *
 * Payload encoding:
 * - Uint8Array → raw bytes, flagged `payloadIsBinary: true`
 * - anything else → UTF-8 JSON bytes (handled transparently by
 *   @bufbuild/protobuf — base64 in JSON transport, raw in binary)
 *
 * A payload `JSON.stringify` cannot represent (`undefined`, a function, a
 * symbol) encodes as the `null` miss sentinel, and a zero-length non-binary
 * payload decodes back to `null` — the same normalization
 * `../../codecs/outputs-frame.ts` applies, so a miss reads identically over
 * gRPC and HTTP. See `tests/rigs/stub.ts` for why `null` is the sentinel.
 *
 * A listing's payload is a list of `[uri, payload]` rows. `outputToProto`
 * sends it as JSON like any other value, so rows' bytes cross as
 * `{"0":123,…}`. `outputToProtoNested` sends a list carrying bytes as
 * `rows` instead, and `outputFromProto` always reads `rows` back.
 */

import { create } from "@bufbuild/protobuf";
import type {
  Output,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core";
import { isOutputListWithBytes } from "../../codecs/outputs-frame.ts";
import {
  OutputProtoSchema,
  ReceiveResultProtoSchema,
  StatusResponseSchema,
} from "./gen/b3nd_pb.ts";
import type {
  OutputProto,
  ReceiveResultProto,
  StatusResponse,
} from "./gen/b3nd_pb.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function encodePayload(
  payload: unknown,
): { payload: Uint8Array; payloadIsBinary: boolean } {
  if (payload instanceof Uint8Array) return { payload, payloadIsBinary: true };
  return {
    payload: enc.encode(JSON.stringify(payload) ?? "null"),
    payloadIsBinary: false,
  };
}

function decodePayload(bytes: Uint8Array, isBinary: boolean): unknown {
  if (isBinary) return bytes;
  const json = dec.decode(bytes);
  return json.length > 0 ? JSON.parse(json) : null;
}

// ── Output ↔ OutputProto ─────────────────────────────────────────────────

export function outputToProto<T>(out: Output<T>): OutputProto {
  const [uri, payload] = out;
  const enc = encodePayload(payload);
  return create(OutputProtoSchema, {
    uri,
    payload: enc.payload,
    payloadIsBinary: enc.payloadIsBinary,
  });
}

/**
 * Like `outputToProto`, but a list of outputs carrying bytes (a listing:
 * rows, then a cursor row) goes out as `rows`, one `OutputProto` per row,
 * so each row keeps its bytes. Rows are encoded flat: nesting stops at
 * one level, and a `Uint8Array` deeper than a row's own payload stays
 * JSON. Use it only for a reader that asked for nested lists; a reader
 * built before `rows` reads such a slot as `null` (binary) or rejects it
 * (JSON). Which lists nest is `isOutputListWithBytes`, shared with every
 * transport.
 */
export function outputToProtoNested<T>(out: Output<T>): OutputProto {
  const [uri, payload] = out;
  if (!isOutputListWithBytes(payload)) return outputToProto(out);
  return create(OutputProtoSchema, {
    uri,
    rows: payload.map((row) => outputToProto(row)),
  });
}

/**
 * Decode an `OutputProto`. A slot with `rows` decodes to the list of
 * rows, each by the flat rules (bytes or JSON); `rows` inside a row are
 * ignored. A slot without `rows` decodes exactly as before.
 */
export function outputFromProto<T = unknown>(p: OutputProto): Output<T> {
  if (p.rows.length > 0) {
    return [p.uri, p.rows.map(flatOutputFromProto) as T];
  }
  return flatOutputFromProto<T>(p);
}

function flatOutputFromProto<T = unknown>(p: OutputProto): Output<T> {
  return [p.uri, decodePayload(p.payload, p.payloadIsBinary) as T];
}

// ── ReceiveResult ↔ ReceiveResultProto ──────────────────────────────────

export function receiveResultToProto(r: ReceiveResult): ReceiveResultProto {
  return create(ReceiveResultProtoSchema, {
    accepted: r.accepted,
    error: r.error ?? "",
  });
}

export function receiveResultFromProto(r: ReceiveResultProto): ReceiveResult {
  return { accepted: r.accepted, ...(r.error ? { error: r.error } : {}) };
}

// ── StatusResult ↔ StatusResponse ────────────────────────────────────────

export function statusResultToResponse(r: StatusResult): StatusResponse {
  return create(StatusResponseSchema, {
    status: r.status,
    message: r.message ?? "",
    schemaJson: r.schema ? JSON.stringify(r.schema) : "",
    fnsJson: r.fns ? JSON.stringify(r.fns) : "",
    detailsJson: r.details ? JSON.stringify(r.details) : "",
  });
}

export function statusResponseToResult(r: StatusResponse): StatusResult {
  return {
    status: r.status as StatusResult["status"],
    ...(r.message ? { message: r.message } : {}),
    ...(r.schemaJson ? { schema: JSON.parse(r.schemaJson) as string[] } : {}),
    ...(r.fnsJson ? { fns: JSON.parse(r.fnsJson) as string[] } : {}),
    ...(r.detailsJson
      ? { details: JSON.parse(r.detailsJson) as Record<string, unknown> }
      : {}),
  };
}
