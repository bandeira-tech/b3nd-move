/**
 * @module
 * Standard action functions — one thin wrapper per pin method.
 *
 * Every transport routes a wire request to an `action` function inside
 * its `Route`. The four standard ones bound here cover the pin's full
 * surface: `status`, `receive`, `read`, `observe`. Custom routes
 * supply their own function — see `src/router/route.ts` for the
 * contract.
 *
 * Materialization of `ReadableStream<Uint8Array>` payloads (turning
 * them into concrete `Uint8Array` per slot) is the operator-declared
 * codec's responsibility, not the action layer's. Each transport's
 * batch-payload codec — `httpOutputsFrame`, `wsJsonEnvelope`,
 * `grpcProto`, `mcpTextJsonStringify`, etc. — handles materialization
 * inside its own encoder when its wire requires a concrete shape;
 * codecs that stream (e.g. http-get-content's pass-through, future
 * chunked variants) pass streams through unchanged.
 *
 * @example
 * ```ts
 * import { statusAction } from "@bandeira-tech/b3nd-move/actions/standard";
 *
 * route({
 *   on: httpRequest("GET", "/api/v1/status"),
 *   decode: () => [] as const,
 *   action: statusAction,
 *   encode: (res) => json(res),
 * });
 * ```
 */

import type {
  B3ndError,
  Output,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import type { Action } from "../router/route.ts";

/** `pin.status()`. */
export const statusAction: Action<readonly [], Promise<StatusResult>> = (pin) =>
  Promise.resolve(pin.status());

/** `pin.receive(outputs)`. */
export const receiveAction: Action<
  readonly [outputs: Output[]],
  PromiseLike<ReceiveResult[]>
> = (pin, [outputs]) => pin.receive(outputs);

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

/** The receive action for an `ack` choice. */
export const receiveActionFor = (ack: ReceiveAck = "pipeline") =>
  ack === "settled" ? receiveSettledAction : receiveAction;

/**
 * The part of a rig's operation handle `receiveSettledAction` relies on.
 * Duck-typed so this package keeps no dependency on the rig's class.
 */
interface SettlingOperation extends PromiseLike<ReceiveResult[]> {
  on(
    event: "handle:emit",
    handler: (e: { input: Output; emissions: Output[] }) => unknown,
  ): unknown;
  on(
    event: "route:error",
    handler: (
      e: { emission: Output; error?: string; errorDetail?: B3ndError },
    ) => unknown,
  ): unknown;
  readonly settled: PromiseLike<unknown>;
}

/**
 * `pin.receive(outputs)`, answering only once the outputs have been
 * handed to every connection and each has answered.
 *
 * A rig acknowledges when its programs accept an output and dispatches to
 * its connections afterwards, so its plain answer can say
 * `accepted: true` for an output a store then refuses. A local caller can
 * wait on the operation handle. A remote caller cannot: no handle crosses
 * the wire. This action does the waiting on the caller's behalf and folds
 * what the connections said back into the answer.
 *
 * The rule is the strict one: an output is `accepted` only if every
 * connection it was dispatched to accepted it. The first refusal's error
 * is reported.
 *
 * A node that is not a rig (no operation handle) already answers for
 * itself, and its answer passes through unchanged.
 */
export const receiveSettledAction: Action<
  readonly [outputs: Output[]],
  Promise<ReceiveResult[]>
> = async (pin, [outputs]) => {
  const op = pin.receive(outputs) as
    & PromiseLike<ReceiveResult[]>
    & Partial<SettlingOperation>;
  if (typeof op.on !== "function" || op.settled === undefined) return await op;

  // emission → the input output it was derived from
  const owner = new Map<Output, Output>();
  // input output (and its uri, as a fallback) → its first refusal
  const refused = new Map<Output | string, ReceiveResult>();
  op.on("handle:emit", ({ input, emissions }) => {
    for (const emission of emissions) owner.set(emission, input);
  });
  op.on("route:error", ({ emission, error, errorDetail }) => {
    const input = owner.get(emission) ?? emission;
    const refusal: ReceiveResult = {
      accepted: false,
      error: error ?? "not stored",
      ...(errorDetail ? { errorDetail } : {}),
    };
    if (!refused.has(input)) refused.set(input, refusal);
    if (!refused.has(input[0])) refused.set(input[0], refusal);
  });

  const results = await op;
  await op.settled;
  if (refused.size === 0) return results;
  return results.map((result, i) =>
    result.accepted
      ? refused.get(outputs[i]) ?? refused.get(outputs[i][0]) ?? result
      : result
  );
};

/**
 * `pin.read(urls)` — passthrough. The shared action owns no wire
 * knowledge; per-transport codecs materialize stream payloads when
 * the wire requires a concrete shape (see `src/codecs/<wire>/`).
 */
export const readAction: Action<
  readonly [urls: string[]],
  Promise<Output[]>
> = (pin, [urls]) => pin.read(urls);

/** `pin.observe(urls, signal)`. The signal flows from the dispatcher. */
export const observeAction: Action<
  readonly [urls: string[]],
  AsyncIterable<readonly string[]>
> = (pin, [urls], signal) => pin.observe(urls, signal);
