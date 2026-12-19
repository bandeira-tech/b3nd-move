/**
 * HttpClient — HTTP implementation of ProtocolInterfaceNode.
 *
 * Speaks the wire shape served by `httpApi` in `service.ts`. Each
 * batch route packs its string list into the `?u=<b64>` query slot
 * (see `../codecs/url-list.ts`) so routing / auth / observability
 * can decide on a request without parsing the body. The receive
 * request body and the read response body are both opaque
 * `application/octet-stream`: receive uses `bytes-list` framing
 * (see `../codecs/bytes-list.ts`), read uses `outputs-frame` (see
 * `../codecs/outputs-frame.ts`). The move layer never JSON-parses
 * `Uint8Array` payloads in either direction.
 *
 *   GET  /api/v1/status            — status (sole status endpoint)
 *   POST /api/v1/receive?u=<b64>   — `u=` is a URI list (resource
 *                                   identifiers, one per payload);
 *                                   body: framed payload bytes
 *   POST /api/v1/read?u=<b64>      — `u=` is a URL list (locators —
 *                                   may carry patterns / listings /
 *                                   queries); no request body; the
 *                                   response is an outputs-frame
 *                                   stream (uri + payload per slot)
 *   POST /api/v1/observe?u=<b64>   — `u=` is a URL list; no body;
 *                                   NDJSON response of frames
 *
 * `receive` payloads must be `Uint8Array` — the producing app
 * encodes once at its own boundary using whatever schema it shares
 * with the consumer. No schema validation happens here; only at the
 * edges where the schema is known.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { RequestError, TimeoutError, TransportError } from "../errors.ts";
import { encodeBytesList } from "../codecs/bytes-list.ts";
import { encodeUrlList } from "../codecs/url-list.ts";
import type { HttpBatchCodec } from "./codec.ts";

/** The request about to go on the wire. Mutate any field. */
export interface HttpPreSendRequest {
  url: URL;
  headers: Headers;
  body: BodyInit | null;
}

/**
 * Pre-send hook for HTTP requests. Runs after the default URL,
 * headers, and body are built; mutate the fields in place. Compose
 * multiple behaviors by chaining function calls inside the hook.
 */
export type HttpPreSend = (
  req: HttpPreSendRequest,
) => void | Promise<void>;

/** Configuration for `HttpClient`. */
export interface HttpClientConfig {
  /** Base URL of the HTTP API. */
  url: string;
  /** Codec matching the operator's `httpApi({ codec })`. Required. */
  codec: HttpBatchCodec;
  /** Optional custom headers. */
  headers?: Record<string, string>;
  /**
   * How long one `receive`, `read` or `status` may take, in
   * milliseconds, from the request leaving to the last byte of the
   * answer being read (default: 30000). `observe` is not bounded by it;
   * the caller's signal ends that.
   */
  timeout?: number;
  /**
   * The function requests are sent with. Defaults to the global `fetch`,
   * looked up at each call. Pass another to reach a node that is not at
   * a public address: a Cloudflare service binding, a handler in the
   * same process, a test double.
   *
   * @example
   * ```ts
   * // A Worker talking to another Worker through a service binding.
   * new HttpClient({ url: "https://node", codec, fetch: (input, init) => env.NODE.fetch(input, init) });
   * // A node in the same process, with no socket in between.
   * const handle = httpApi(rig, { codec });
   * new HttpClient({ url: "http://in-process", codec, fetch: (input, init) => handle(new Request(input, init)) });
   * ```
   */
  fetch?: typeof fetch;
  /**
   * Pre-send hook. Receives the in-flight request; mutate `url`,
   * `headers`, or `body` before it leaves. Use this for auth, tracing,
   * signing, etc.
   *
   * @example
   * ```ts
   * new HttpClient({
   *   url,
   *   codec,
   *   preSend: (r) => r.headers.set("Authorization", `Bearer ${getToken()}`),
   * });
   * ```
   */
  preSend?: HttpPreSend;
}

export class HttpClient implements ProtocolInterfaceNode {
  private baseUrl: string;
  private codec: HttpBatchCodec;
  private headers: Record<string, string>;
  private timeout: number;
  private preSend: HttpPreSend | undefined;
  private send: typeof fetch;

  /** The base URL this client connects to. */
  readonly url: string;

  constructor(config: HttpClientConfig) {
    this.baseUrl = config.url.replace(/\/$/, ""); // Remove trailing slash
    this.url = this.baseUrl;
    this.codec = config.codec;
    this.headers = config.headers || {};
    this.timeout = config.timeout || 30000;
    this.preSend = config.preSend;
    // The global is looked up at each call, so replacing it later (a
    // polyfill, a test) is seen by clients made before.
    this.send = config.fetch ?? ((input, init) => fetch(input, init));
  }

  /**
   * Build the in-flight request and run the preSend hook.
   *
   * Used by both unary `request()` and long-lived streaming requests
   * (`observe`) so auth-style hooks fire once per connection. The
   * caller passes an already-prepared `body` (or `null` for no body)
   * plus the `Content-Type` to advertise; no auto-serialization
   * happens here.
   */
  private async prepare(
    path: string,
    body: BodyInit | null = null,
    contentType?: string,
  ): Promise<{ url: URL; headers: Headers; body: BodyInit | null }> {
    const headers = new Headers({ ...this.headers });
    if (body !== null && contentType) {
      headers.set("Content-Type", contentType);
    }
    const req: HttpPreSendRequest = {
      url: new URL(`${this.baseUrl}${path}`),
      headers,
      body,
    };
    if (this.preSend) await this.preSend(req);
    return { url: req.url, headers: req.headers, body: req.body };
  }

  /**
   * One request and the reading of its answer, under one deadline.
   *
   * `consume` reads the response; the deadline covers it, so an answer
   * that starts and then stalls times out like one that never starts.
   * A failure to send is a `TransportError`, running out of time a
   * `TimeoutError`, and whatever `consume` throws is thrown as it is.
   * The deadline holds even when the `fetch` in use ignores its signal.
   */
  private async request<T>(
    path: string,
    init: { method: string; body?: BodyInit | null; contentType?: string },
    operation: string,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new TimeoutError("http", this.timeout, operation));
        controller.abort();
      }, this.timeout);
    });
    const work = (async () => {
      let response: Response;
      try {
        const { url, headers, body } = await this.prepare(
          path,
          init.body ?? null,
          init.contentType,
        );
        response = await this.send(url, {
          method: init.method,
          headers,
          body,
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw new TimeoutError("http", this.timeout, operation, {
            cause: error,
          });
        }
        throw new TransportError(
          "http",
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
      return await consume(response);
    })();
    // When the deadline wins, the abandoned work fails later; that
    // failure has nobody to tell.
    work.catch(() => {});
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Receive a batch of outputs.
   *
   * Each entry's first slot is a URI — `receive` writes a specific
   * resource at a specific identifier, no pattern / listing /
   * higher-order semantics. Payloads must be `Uint8Array`; the move
   * layer is opaque past the URI. Invalid entries (non-string URI,
   * non-bytes payload) are rejected per-slot with an error result
   * without sending the request. The producing app is the only
   * place that has the schema, so it's the only place that encodes.
   *
   * @param msgs Array of `Output` tuples `[uri, Uint8Array]`.
   * @returns One `ReceiveResult` per input output, in input order.
   */
  async receive(msgs: Output[]): Promise<ReceiveResult[]> {
    // Pre-validate URIs and payload shape — return per-slot error results
    // for invalid entries without sending.
    const results: (ReceiveResult | null)[] = msgs.map(([uri, payload]) => {
      if (!uri || typeof uri !== "string") {
        return { accepted: false, error: "Output URI is required" };
      }
      if (!(payload instanceof Uint8Array)) {
        return {
          accepted: false,
          error: "Payload must be Uint8Array",
        };
      }
      return null;
    });

    const validIndices: number[] = [];
    const validUris: string[] = [];
    const validPayloads: Uint8Array[] = [];
    for (let i = 0; i < msgs.length; i++) {
      if (results[i] === null) {
        validIndices.push(i);
        validUris.push(msgs[i][0]);
        validPayloads.push(msgs[i][1] as Uint8Array);
      }
    }
    if (validUris.length === 0) return results as ReceiveResult[];

    try {
      const u = encodeUrlList(validUris);
      // Cast around lib.dom's `BodyInit` insisting on `ArrayBuffer`
      // (not `ArrayBufferLike`) for typed-array bodies. `fetch`
      // accepts the Uint8Array fine at runtime.
      const body = encodeBytesList(
        validPayloads,
        { lenSize: 4 },
      ) as unknown as BodyInit;
      const answer = await this.request(
        `/api/v1/receive?u=${u}`,
        {
          method: "POST",
          body,
          contentType: "application/octet-stream",
        },
        "receive",
        async (response) =>
          response.ok
            ? { results: await response.json() as ReceiveResult[] }
            : {
              refused: `HTTP ${response.status} ${response.statusText}`
                .trim(),
            },
      );

      if ("refused" in answer) {
        for (const idx of validIndices) {
          results[idx] = { accepted: false, error: answer.refused };
        }
      } else {
        const serverResults = answer.results;
        for (let j = 0; j < validIndices.length; j++) {
          results[validIndices[j]] = serverResults[j] ?? {
            accepted: false,
            error: "No result from server",
          };
        }
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      for (const idx of validIndices) {
        results[idx] = { accepted: false, error: errorMsg };
      }
    }

    return results as ReceiveResult[];
  }

  async read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    if (urls.length === 0) return [];
    const u = encodeUrlList(urls);
    return await this.request(
      `/api/v1/read?u=${u}`,
      { method: "POST" },
      "read",
      async (response) => {
        if (!response.ok) {
          const body = await response.text();
          throw new RequestError(
            "http",
            `read failed: HTTP ${response.status} ${response.statusText}${
              body ? `: ${body}` : ""
            }`,
            {
              status: response.status,
              body,
              operation: "read",
            },
          );
        }
        // Hand the Response off to the codec — it owns the wire shape.
        try {
          return (await this.codec.decodeReadResponse(response)) as Output<
            T
          >[];
        } catch (e) {
          throw new RequestError(
            "http",
            `read failed: ${e instanceof Error ? e.message : String(e)}`,
            { status: response.status, operation: "read" },
          );
        }
      },
    );
  }

  async *observe(
    urls: string[],
    signal: AbortSignal,
  ): AsyncIterable<readonly string[]> {
    if (urls.length === 0) return;

    const u = encodeUrlList(urls);
    const { url, headers, body } = await this.prepare(
      `/api/v1/observe?u=${u}`,
    );

    let response: Response;
    try {
      response = await this.send(url, {
        method: "POST",
        headers,
        body,
        signal,
      });
    } catch (err) {
      if (signal.aborted) return;
      throw new TransportError(
        "http",
        err instanceof Error ? err.message : String(err),
        { cause: err },
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new RequestError(
        "http",
        `observe failed: HTTP ${response.status} ${response.statusText}${
          text ? `: ${text}` : ""
        }`,
        { status: response.status, body: text, operation: "observe" },
      );
    }
    if (!response.body) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let buffer = "";
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          // Frame shape: `string[]` — batch of uris that fired.
          // Anything else (e.g. an error envelope `{ error }`) is
          // skipped — observe yields only well-formed frames.
          if (
            Array.isArray(parsed) &&
            parsed.every((u) => typeof u === "string")
          ) {
            yield parsed as readonly string[];
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
  }

  async status(): Promise<StatusResult> {
    try {
      return await this.request(
        "/api/v1/status",
        { method: "GET" },
        "status",
        async (response): Promise<StatusResult> =>
          response.ok ? await response.json() as StatusResult : {
            status: "unhealthy",
            message: `status check failed: HTTP ${response.status}`,
          },
      );
    } catch (error) {
      return {
        status: "unhealthy",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
