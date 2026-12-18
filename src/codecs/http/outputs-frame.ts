/**
 * @module
 * `httpOutputsFrame` — the default HTTP batch codec. Packages today's
 * baked behavior as an explicit, operator-declared codec.
 *
 * Wire shape:
 *   - **read response:** `application/octet-stream` framed by
 *     `outputs-frame` (`../outputs-frame.ts`). One slot per result;
 *     `<flag><uri><payload>` per slot. Bytes verbatim on flag=1; JSON
 *     fallback on flag=0.
 *   - **receive body:** `application/octet-stream` carrying
 *     `bytes-list` framed payloads (lenSize=4), paired position-wise
 *     with the URIs in the `?u=` query (`../url-list.ts`).
 *     Or, when a payload is `null` (a delete):
 *     `application/vnd.b3nd.outputs-frame` carrying an outputs-frame,
 *     whose URIs must equal the `?u=` list.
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
import {
  decodeOutputsFrame,
  encodeOutputsFrame,
  OUTPUTS_FRAME_TYPE,
} from "../outputs-frame.ts";
import { decodeUrlList } from "../url-list.ts";
import { decodeBytesList } from "../bytes-list.ts";
import { defaultScheduler, type Scheduler } from "../scheduler.ts";
import { materializeStreams } from "../materialize.ts";

export interface HttpOutputsFrameOptions {
  /** Fan-out scheduler for per-slot stream materialization. Defaults to `Promise.all`. */
  scheduler?: Scheduler;
  /**
   * Accept the frame form of the receive body, in which a slot may be
   * `null`: a delete, by the stores' convention. Off by default, because
   * turning it on lets a remote caller remove outputs, which the bytes-only
   * body never could. An operator opts in.
   */
  deletes?: boolean;
}

export function httpOutputsFrame(
  opts: HttpOutputsFrameOptions = {},
): HttpBatchCodec {
  const scheduler = opts.scheduler ?? defaultScheduler;
  return {
    name: "outputs-frame",
    async encode(outputs, ctx): Promise<Response> {
      const concrete = await materializeStreams(outputs, scheduler, ctx.signal);
      // Cast around lib.dom's `BodyInit` not accepting
      // `Uint8Array<ArrayBufferLike>` for typed-array bodies.
      return new Response(
        encodeOutputsFrame(concrete) as unknown as BodyInit,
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
      const type = (req.headers.get("content-type") ?? "").split(";")[0]
        .trim().toLowerCase();
      if (type === OUTPUTS_FRAME_TYPE) {
        if (!opts.deletes) {
          throw new TypeError(
            "httpOutputsFrame.decode: This node does not take the frame form of the receive body",
          );
        }
        // The frame form: one slot per output, each with its own flag, so
        // a slot can carry `null` (a delete). `u` still names every URI,
        // in order, so whatever decides on `u` decides on the truth.
        const outputs = decodeOutputsFrame(body);
        if (
          outputs.length !== uris.length ||
          outputs.some(([uri], i) => uri !== uris[i])
        ) {
          throw new TypeError(
            "httpOutputsFrame.decode: The frame's URIs do not match the ?u= list",
          );
        }
        // Bytes or nothing. This layer still hands no parsed JSON to a node.
        for (const [, payload] of outputs) {
          if (payload !== null && !(payload instanceof Uint8Array)) {
            throw new TypeError(
              "httpOutputsFrame.decode: A receive payload is bytes, or null to delete",
            );
          }
        }
        return outputs;
      }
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
