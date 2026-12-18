/**
 * @module
 * `POST /api/v1/receive` — `rig.receive(outputs)` over the operator-
 * declared `HttpBatchCodec`. The codec parses the body into
 * `Output[]`; the route forwards to `receiveAction` and replies with
 * JSON per-slot results.
 */

import { receiveAction, receiveSettledAction } from "../actions/standard.ts";
import { BadRequest } from "../router/errors.ts";
import type { HttpBatchCodec } from "./codec.ts";
import { httpRequest, route } from "./router.ts";
import { json } from "./wire.ts";

/**
 * When the answer to `receive` is given.
 *
 * - `"pipeline"` (default): as soon as the node's programs have accepted
 *   or refused each output. A rig dispatches to its connections after
 *   that, so `accepted: true` does not yet mean stored.
 * - `"settled"`: once every connection has answered. `accepted: true`
 *   then means every connection the output went to accepted it.
 */
export type ReceiveAck = "pipeline" | "settled";

export function receiveRoute(
  codec: HttpBatchCodec,
  ack: ReceiveAck = "pipeline",
) {
  return route({
    on: httpRequest("POST", "/api/v1/receive"),
    decode: async ({ req }) => {
      let outputs;
      try {
        outputs = await codec.decode(req);
      } catch (e) {
        throw new BadRequest(e instanceof Error ? e.message : String(e));
      }
      return [outputs] as const;
    },
    action: ack === "settled" ? receiveSettledAction : receiveAction,
    encode: (results) => json(results, 200),
  });
}
