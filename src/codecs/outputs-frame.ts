/**
 * @module
 * Outputs-frame codec — packs / unpacks a list of `Output` tuples
 * `[uri, payload]` into a single self-delimiting buffer.
 *
 *   slot = <u8 flag><u16 uri-len BE><uri utf8><u32 payload-len BE><payload>
 *   buf  = slot × N (read to end of buffer)
 *
 * `flag` is `1` when `payload` is a `Uint8Array` (raw bytes on the
 * wire) and `0` when it's any other value (the codec JSON-stringifies
 * it and UTF-8 encodes the result — exactly the gRPC `payloadIsBinary`
 * fallback in `../grpc/proto/convert.ts`, just inlined per slot).
 * Bytes payloads round-trip without any JSON layer touching them.
 *
 * `flag` is `2` for a list of outputs: a payload that is an array of
 * `[uri, payload]` rows, at least one of which holds a `Uint8Array`.
 * That is the shape a node answers a listing with (`?fn=ls`, finds,
 * templates, searches): the rows, then a cursor row such as
 * `[cursorUri, { next }]`. The slot's payload is a nested frame of the
 * same grammar, so each row keeps its bytes (flag 1) or its JSON
 * (flag 0). Without it, JSON turns every row's bytes into
 * `{"0":123,"1":34,…}`: the wrong type, and five to seven times the size.
 *
 * Flag 2 goes out only when the encoder is told the reader understands
 * it (`nestedLists`); readers built before it throw `Invalid slot flag`.
 * The decoder always accepts it. A nested frame holds any number of rows:
 * `maxCount` caps the slots of a frame (one per URL read), not the rows
 * of one slot, which are bounded by that slot's `maxPayloadBytes` as the
 * JSON list they replace is. Nesting stops at one level: rows inside
 * a nested frame are flag 0 or 1 only, and a `Uint8Array` deeper than a
 * row's own payload (inside an object, or a list inside a row) stays
 * JSON, as before. The frame's unit is an `Output`, and a row is one;
 * anything deeper is an arbitrary value, which needs a tagged value
 * encoding rather than a slot kind.
 *
 * URI length is a u16 (the same ceiling as `url-list.ts`); payload
 * length is a u32 (matching receive's `bytes-list` at `lenSize: 4`).
 *
 * Used by `../http/read.ts` to ship `Output<unknown>[]` over an
 * `application/octet-stream` response without paying `JSON.stringify`
 * on byte payloads — fixing the asymmetry where `receive` posts opaque
 * bytes but `read` used to come back JSON-mangled.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";

const URI_MAX = 0xffff; // u16
const PAYLOAD_MAX = 0xffffffff; // u32

const FLAG_JSON = 0;
const FLAG_BYTES = 1;
const FLAG_LIST = 2;

export interface OutputsFrameOptions {
  /**
   * Hard cap on top-level slot count. Default `1024`. Rows inside a nested
   * frame do not count: they are one slot's payload, bounded by
   * `maxPayloadBytes` like the JSON list they replace, so an unpaged
   * listing of any length nests.
   */
  maxCount?: number;
  /**
   * Hard cap on a single payload's byte length. Default `4 GiB - 1`.
   * Applies to each row inside a nested frame and to the nested frame
   * as a whole, which is its slot's payload.
   */
  maxPayloadBytes?: number;
  /**
   * Encode only. Send lists of outputs that carry bytes as nested
   * frames (flag 2). Default `false`: set it only when the reader has
   * said it understands flag 2, since older decoders reject it.
   */
  nestedLists?: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/**
 * Encode an `Output[]` list to a single buffer. Throws `TypeError` on
 * invalid URI (non-string / empty), `RangeError` on size overflow,
 * and propagates any `JSON.stringify` error for non-bytes payloads.
 *
 * A payload `JSON.stringify` cannot represent — `undefined`, a function,
 * a symbol — encodes as the `null` miss sentinel. `JSON.stringify` returns
 * `undefined` (not a string) for those, and `TextEncoder.encode(undefined)`
 * falls back to its `""` default, so encoding verbatim would emit a
 * zero-length JSON slot that `decodeOutputsFrame` cannot parse.
 *
 * With `nestedLists`, a list of outputs that carries bytes goes out as
 * a nested frame, whatever its row count. When the list does not fit one
 * (a row URI over the u16 ceiling, a row over `maxPayloadBytes`) it goes
 * out as JSON, as it would without the option, so asking for nesting
 * never fails a read that would have succeeded.
 */
export function encodeOutputsFrame(
  outputs: readonly Output[],
  options?: OutputsFrameOptions,
): Uint8Array {
  return encodeFrame(
    outputs,
    options,
    options?.nestedLists === true,
    options?.maxCount ?? 1024,
  );
}

function encodeFrame(
  outputs: readonly Output[],
  options: OutputsFrameOptions | undefined,
  lists: boolean,
  maxCount: number,
): Uint8Array {
  const maxPayloadBytes = options?.maxPayloadBytes ?? PAYLOAD_MAX;
  if (outputs.length > maxCount) {
    throw new RangeError(`outputs exceeds maxCount=${maxCount}`);
  }

  const uriBufs: Uint8Array[] = [];
  const payloadBufs: Uint8Array[] = [];
  const flags: number[] = [];
  let total = 0;
  for (const [uri, payload] of outputs) {
    if (typeof uri !== "string" || uri.length === 0) {
      throw new TypeError("Output URI must be a non-empty string");
    }
    const u = enc.encode(uri);
    if (u.length > URI_MAX) {
      throw new RangeError(`URI exceeds ${URI_MAX} bytes (length=${u.length})`);
    }
    let p: Uint8Array;
    let flag = FLAG_JSON;
    const list = lists && isOutputListWithBytes(payload)
      ? encodeList(payload, options)
      : null;
    if (payload instanceof Uint8Array) {
      p = payload;
      flag = FLAG_BYTES;
    } else if (list) {
      p = list;
      flag = FLAG_LIST;
    } else {
      p = enc.encode(JSON.stringify(payload) ?? "null");
    }
    if (p.length > maxPayloadBytes) {
      throw new RangeError(
        `payload exceeds maxPayloadBytes=${maxPayloadBytes} (length=${p.length})`,
      );
    }
    uriBufs.push(u);
    payloadBufs.push(p);
    flags.push(flag);
    total += 1 + 2 + u.length + 4 + p.length;
  }

  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  for (let i = 0; i < outputs.length; i++) {
    buf[off] = flags[i];
    off += 1;
    view.setUint16(off, uriBufs[i].length, false);
    off += 2;
    buf.set(uriBufs[i], off);
    off += uriBufs[i].length;
    view.setUint32(off, payloadBufs[i].length, false);
    off += 4;
    buf.set(payloadBufs[i], off);
    off += payloadBufs[i].length;
  }
  return buf;
}

/**
 * The rows as a nested frame, or `null` when they do not fit one (a URI
 * or payload over its ceiling). The caller then sends the list as JSON,
 * as it would have without nesting. The row count is not capped.
 */
function encodeList(
  rows: readonly Output[],
  options: OutputsFrameOptions | undefined,
): Uint8Array | null {
  try {
    return encodeFrame(rows, options, false, Infinity);
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

/**
 * True when `payload` is an array whose every element is a
 * `[uri, payload]` pair with a non-empty string URI, and at least one
 * row's payload is a `Uint8Array`. Lists without bytes stay JSON, so
 * their wire bytes do not change. Indexed loop, not `every`: `every`
 * skips holes in a sparse array, and a hole is not a row. Every
 * transport nests by this rule (`./nested-lists.ts`).
 */
export function isOutputListWithBytes(
  payload: unknown,
): payload is Output[] {
  if (!Array.isArray(payload)) return false;
  let bytes = false;
  for (let i = 0; i < payload.length; i++) {
    const row = payload[i];
    if (
      !Array.isArray(row) || row.length !== 2 ||
      typeof row[0] !== "string" || row[0].length === 0
    ) {
      return false;
    }
    if (row[1] instanceof Uint8Array) bytes = true;
  }
  return bytes;
}

/**
 * Decode an outputs-frame buffer into `Output[]`. Raw-bytes payloads
 * are returned as subarray views into `buf` — no copies. JSON-fallback
 * slots are `JSON.parse`d. Throws on truncation, bad UTF-8 / JSON, or
 * policy violation; the route layer surfaces those as transport errors.
 *
 * A zero-length JSON-fallback slot decodes to the `null` miss sentinel.
 * No `JSON.stringify` output is ever empty, so the length is unambiguous;
 * encoders predating the `undefined` normalization above emit that shape
 * for an absent payload.
 *
 * A flag-2 slot decodes to the array of rows it was encoded from, each
 * row a `[uri, payload]` pair decoded by the same rules.
 * `maxPayloadBytes` applies to the nested frame and to each row inside
 * it; `maxCount` caps top-level slots only, not a nested frame's rows.
 */
export function decodeOutputsFrame(
  buf: Uint8Array,
  options?: OutputsFrameOptions,
): Output[] {
  return decodeFrame(buf, options, true, options?.maxCount ?? 1024);
}

function decodeFrame(
  buf: Uint8Array,
  options: OutputsFrameOptions | undefined,
  lists: boolean,
  maxCount: number,
): Output[] {
  const maxPayloadBytes = options?.maxPayloadBytes ?? PAYLOAD_MAX;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Output[] = [];
  let off = 0;
  while (off < buf.length) {
    if (off + 1 > buf.length) throw new TypeError("Truncated slot flag");
    const flag = buf[off];
    off += 1;
    if (
      flag !== FLAG_JSON && flag !== FLAG_BYTES &&
      !(flag === FLAG_LIST && lists)
    ) {
      throw new TypeError(`Invalid slot flag: ${flag}`);
    }
    if (off + 2 > buf.length) throw new TypeError("Truncated URI length");
    const uriLen = view.getUint16(off, false);
    off += 2;
    if (uriLen === 0) throw new TypeError("Empty URI in slot");
    if (off + uriLen > buf.length) throw new TypeError("Truncated URI body");
    let uri: string;
    try {
      uri = dec.decode(buf.subarray(off, off + uriLen));
    } catch {
      throw new TypeError("Invalid UTF-8 in URI");
    }
    off += uriLen;
    if (off + 4 > buf.length) throw new TypeError("Truncated payload length");
    const payloadLen = view.getUint32(off, false);
    off += 4;
    if (payloadLen > maxPayloadBytes) {
      throw new TypeError(
        `payload exceeds maxPayloadBytes=${maxPayloadBytes} (length=${payloadLen})`,
      );
    }
    if (off + payloadLen > buf.length) {
      throw new TypeError("Truncated payload body");
    }
    const payloadBytes = buf.subarray(off, off + payloadLen);
    off += payloadLen;
    let payload: unknown;
    if (flag === FLAG_BYTES) {
      payload = payloadBytes;
    } else if (flag === FLAG_LIST) {
      payload = decodeFrame(payloadBytes, options, false, Infinity);
    } else if (payloadLen === 0) {
      payload = null;
    } else {
      let text: string;
      try {
        text = dec.decode(payloadBytes);
      } catch {
        throw new TypeError("Invalid UTF-8 in JSON-fallback payload");
      }
      try {
        payload = JSON.parse(text);
      } catch {
        throw new TypeError("Invalid JSON in fallback payload");
      }
    }
    out.push([uri, payload]);
    if (out.length > maxCount) {
      throw new TypeError(`outputs exceeds maxCount=${maxCount}`);
    }
  }
  return out;
}
