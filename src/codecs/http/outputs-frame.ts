/**
 * @module
 * `httpOutputsFrame` — the default HTTP batch codec. Packages today's
 * baked behavior as an explicit, operator-declared codec.
 *
 * Wire shape:
 *   - **read response:** `application/octet-stream` framed by
 *     `outputs-frame` (`../outputs-frame.ts`). One slot per result;
 *     `<flag><uri><payload>` per slot. Bytes verbatim on flag=1; JSON
 *     fallback on flag=0; a list of outputs carrying bytes (a listing)
 *     as a nested frame on flag=2, only when the request asks for it.
 *   - **read request:** the client sends
 *     `Accept: application/octet-stream; outputs-frame=2` to say it
 *     decodes flag 2. Deployed clients throw on an unknown flag, so a
 *     request without the ask gets today's frame, byte for byte. The
 *     ask rides in `Accept` because it is a CORS-safelisted header: a
 *     browser sends it without a preflight, and `withCors` needs no
 *     change. A server that ignores it answers with flags 0 and 1,
 *     which this decoder reads as before.
 *   - **receive body:** `application/octet-stream` carrying
 *     `bytes-list` framed payloads (lenSize=4), paired position-wise
 *     with the URIs in the `?u=` query (`../url-list.ts`).
 *
 * Stream payloads from upstream stores (`b3nd-save` fs/s3/ipfs or
 * custom PINs whose backing medium streams) are materialized to
 * `Uint8Array` per slot inside this codec — the outputs-frame is a
 * concrete-shape codec, so materialization owns the question "make
 * every slot a concrete payload" at the layer that actually requires
 * it.
 *
 * Materialization runs through a `Scheduler` (default `Promise.all`);
 * hosts that need fan-out caps inject one at construction:
 * `httpOutputsFrame({ scheduler: pLimitTo4 })`.
 *
 * The dispatcher's per-request `AbortSignal` flows into the stream
 * pump via `pipeTo({ signal })`, so an aborted request cancels stream
 * consumption at chunk boundaries.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { HttpBatchCodec } from "../../http/codec.ts";
import { decodeOutputsFrame, encodeOutputsFrame } from "../outputs-frame.ts";
import { decodeUrlList } from "../url-list.ts";
import { decodeBytesList } from "../bytes-list.ts";
import { defaultScheduler, type Scheduler } from "../scheduler.ts";
import { materializeStreams } from "../materialize.ts";

/** The read request's `Accept`: "I decode outputs-frame slot kinds up to 2". */
const ACCEPT = "application/octet-stream; outputs-frame=2";

export interface HttpOutputsFrameOptions {
  /** Fan-out scheduler for per-slot stream materialization. Defaults to `Promise.all`. */
  scheduler?: Scheduler;
}

export function httpOutputsFrame(
  opts: HttpOutputsFrameOptions = {},
): HttpBatchCodec {
  const scheduler = opts.scheduler ?? defaultScheduler;
  return {
    accept: ACCEPT,
    async encode(outputs, ctx): Promise<Response> {
      const concrete = await materializeStreams(outputs, scheduler, ctx.signal);
      const nestedLists = acceptsNestedLists(ctx.req.headers.get("Accept"));
      // Cast around lib.dom's `BodyInit` not accepting
      // `Uint8Array<ArrayBufferLike>` for typed-array bodies.
      return new Response(
        encodeOutputsFrame(concrete, { nestedLists }) as unknown as BodyInit,
        {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        },
      );
    },
    async decode(req): Promise<Output[]> {
      const u = new URL(req.url).searchParams.get("u");
      if (!u) {
        throw new TypeError("httpOutputsFrame.decode: Missing ?u= URI list");
      }
      const uris = decodeUrlList(u);
      const body = new Uint8Array(await req.arrayBuffer());
      const payloads = decodeBytesList(body, { lenSize: 4 });
      if (payloads.length !== uris.length) {
        throw new TypeError(
          `httpOutputsFrame.decode: Payload count (${payloads.length}) does not match URI count (${uris.length})`,
        );
      }
      return uris.map((uri, i) => [uri, payloads[i]]);
    },
    async decodeReadResponse(res): Promise<Output[]> {
      const buf = new Uint8Array(await res.arrayBuffer());
      return decodeOutputsFrame(buf);
    },
  };
}

/**
 * True when `accept` lists `application/octet-stream` with an
 * `outputs-frame` parameter of 2 or more, and not at `q=0`. Anything
 * else, including a missing header or a bare wildcard, gets the frame
 * every deployed client reads.
 */
export function acceptsNestedLists(accept: string | null): boolean {
  if (!accept) return false;
  for (const range of accept.split(",")) {
    const [type, ...params] = range.split(";").map((s) => s.trim());
    if (type.toLowerCase() !== "application/octet-stream") continue;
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
    if (Number.isInteger(version) && version >= 2 && q > 0) return true;
  }
  return false;
}
