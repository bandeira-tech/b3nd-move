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

/** How long `receiveSettled` waits for a rig to finish dispatching. */
export const DEFAULT_SETTLE_TIMEOUT_MS = 30_000;

export interface ReceiveSettledOptions {
  /**
   * Upper bound on the wait for the rig to settle. When it passes, every
   * output the pipeline had accepted is answered `accepted: false`: the
   * caller is told the truth, which is that storage was not confirmed.
   * Default `DEFAULT_SETTLE_TIMEOUT_MS`.
   */
  timeoutMs?: number;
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
 *
 * If the rig does not settle within `timeoutMs`, or the request is aborted
 * first, every output the pipeline had accepted is answered
 * `accepted: false`. A refusal that cannot be pinned to one output refuses
 * the whole batch: this action never turns a refusal into an acceptance.
 */
export function receiveSettled(
  opts: ReceiveSettledOptions = {},
): Action<readonly [outputs: Output[]], Promise<ReceiveResult[]>> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;

  return async (pin, [outputs], signal) => {
    const op = pin.receive(outputs) as
      & PromiseLike<ReceiveResult[]>
      & Partial<SettlingOperation>;
    if (typeof op.on !== "function" || op.settled === undefined) {
      return await op;
    }

    // emission → the rig's own tuple for the input it came from. The rig
    // rebuilds each input (a before-hook may rewrite its uri), so this is
    // never the caller's tuple; `indexOf` below maps it back.
    const owner = new Map<Output, Output>();
    const refusals: { input: Output; refusal: ReceiveResult }[] = [];
    op.on("handle:emit", ({ input, emissions }) => {
      for (const emission of emissions) owner.set(emission, input);
    });
    op.on("route:error", ({ emission, error, errorDetail }) => {
      refusals.push({
        input: owner.get(emission) ?? emission,
        refusal: {
          accepted: false,
          error: error ?? "not stored",
          ...(errorDetail ? { errorDetail } : {}),
        },
      });
    });

    // One deadline for the whole call. The rig's `settled` has no failure
    // path (if dispatch itself throws, it never resolves), and the pipeline
    // can stall too, on a hook or a program that never answers. Whichever
    // stalls, the caller is answered, and the wait ends with the request.
    let lost!: (v: "lost") => void;
    const deadline = new Promise<"lost">((resolve) => (lost = resolve));
    const timer = setTimeout(() => lost("lost"), timeoutMs);
    const onAbort = () => lost("lost");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) lost("lost");

    const unconfirmed: ReceiveResult = {
      accepted: false,
      error: "not confirmed: the node did not finish storing in time",
    };
    let results: ReceiveResult[];
    try {
      const piped = await Promise.race([Promise.resolve(op), deadline]);
      if (piped === "lost") return outputs.map(() => unconfirmed);
      results = piped;
      const settled = await Promise.race([
        Promise.resolve(op.settled).then(
          () => "settled" as const,
          () => "lost" as const,
        ),
        deadline,
      ]);
      if (settled === "lost") {
        return results.map((r) => (r.accepted ? unconfirmed : r));
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (refusals.length === 0) return results;

    // Which of the caller's outputs does a refusal belong to? By payload
    // when the payload is an object held by exactly one output (bytes
    // decoded off the wire always are), else by uri when exactly one
    // output has it.
    const indexOf = (input: Output): number => {
      const [uri, payload] = input;
      if (typeof payload === "object" && payload !== null) {
        const byPayload = outputs.flatMap((
          o,
          i,
        ) => (o[1] === payload ? [i] : []));
        if (byPayload.length === 1) return byPayload[0];
      }
      const byUri = outputs.flatMap((o, i) => (o[0] === uri ? [i] : []));
      return byUri.length === 1 ? byUri[0] : -1;
    };
    const folded = [...results];
    let unattributed: ReceiveResult | undefined;
    for (const { input, refusal } of refusals) {
      const i = indexOf(input);
      if (i < 0) unattributed ??= refusal;
      else if (folded[i].accepted) folded[i] = refusal;
    }
    // A refusal that cannot be pinned to one output must not vanish. Better
    // to refuse the whole batch than to answer "accepted" for something a
    // store turned away.
    if (unattributed) {
      const whole: ReceiveResult = {
        ...unattributed,
        error: `a write in this batch was refused: ${unattributed.error}`,
      };
      return folded.map((r) => (r.accepted ? whole : r));
    }
    return folded;
  };
}

/** `receiveSettled()` with the default timeout. */
export const receiveSettledAction: Action<
  readonly [outputs: Output[]],
  Promise<ReceiveResult[]>
> = receiveSettled();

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
