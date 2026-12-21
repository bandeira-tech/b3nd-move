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
 *                                   stream (uri + payload per slot);
 *                                   a list too long for one URL goes
 *                                   out as several such requests
 *                                   (see `maxUrlBytes`)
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
import { encodeUrlList, splitUrlList } from "../codecs/url-list.ts";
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
  /** Request timeout in milliseconds (default: 30000). */
  timeout?: number;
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
  /**
   * Longest URL, in bytes, a `read` request may have (default: 8000).
   *
   * A read's locators travel in its URL, and every server and proxy on
   * the way caps how long a URL it takes. A list that would pass this
   * budget is sent as several requests, one after the other, and their
   * answers are joined in the order the locators were given; a list
   * that fits is one request, as before. Whatever the budget, a request
   * carries at most 1024 locators — the most a server decodes from one.
   *
   * 8000 is the length RFC 9110 asks every HTTP sender and recipient to
   * support, and is under the common 8 KB proxy limit. Raise it when
   * every hop is known to take more (fewer, larger requests); lower it
   * for a hop that takes less, or when `preSend` adds to the URL — the
   * budget is measured before that hook runs. A single locator too long
   * for the budget is still sent, alone.
   */
  maxUrlBytes?: number;
}

/**
 * Default `maxUrlBytes`: the URI length RFC 9110 (section 4.1) asks
 * every sender and recipient to support at a minimum.
 */
const DEFAULT_MAX_URL_BYTES = 8000;

export class HttpClient implements ProtocolInterfaceNode {
  private baseUrl: string;
  private codec: HttpBatchCodec;
  private headers: Record<string, string>;
  private timeout: number;
  private maxUrlBytes: number;
  private preSend: HttpPreSend | undefined;

  /** The base URL this client connects to. */
  readonly url: string;

  constructor(config: HttpClientConfig) {
    this.baseUrl = config.url.replace(/\/$/, ""); // Remove trailing slash
    this.url = this.baseUrl;
    this.codec = config.codec;
    this.headers = config.headers || {};
    this.timeout = config.timeout || 30000;
    this.maxUrlBytes = config.maxUrlBytes ?? DEFAULT_MAX_URL_BYTES;
    if (!(this.maxUrlBytes > 0)) {
      throw new RangeError(
        `maxUrlBytes must be a positive number (got ${config.maxUrlBytes})`,
      );
    }
    this.preSend = config.preSend;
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
   * Unary request with timeout. Wraps network/abort failures in
   * `TransportError` / `TimeoutError` so callers can branch on cause.
   */
  private async request(
    path: string,
    init: { method: string; body?: BodyInit | null; contentType?: string },
    operation?: string,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const { url, headers, body } = await this.prepare(
        path,
        init.body ?? null,
        init.contentType,
      );
      const response = await fetch(url, {
        method: init.method,
        headers,
        body,
        signal: controller.signal,
      });
      return response;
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
      const response = await this.request(`/api/v1/receive?u=${u}`, {
        method: "POST",
        body,
        contentType: "application/octet-stream",
      }, "receive");

      if (!response.ok) {
        const errorMsg = `HTTP ${response.status} ${response.statusText}`
          .trim();
        for (const idx of validIndices) {
          results[idx] = { accepted: false, error: errorMsg };
        }
      } else {
        const serverResults: ReceiveResult[] = await response.json();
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

  /**
   * Read a batch of locators.
   *
   * The locators travel in the request URL. A list too long for one URL
   * (`maxUrlBytes`), or with more locators than a server decodes from
   * one, is sent as several requests in sequence; the answers are joined
   * in the order the locators were given, so the caller sees one read.
   *
   * A request that fails fails the read, the same way a read of one
   * request does: it throws, no later request is sent, and no partial
   * answer is returned. The timeout applies to each request.
   *
   * @param urls Locators to read.
   * @returns The server's outputs, in locator order.
   */
  async read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    if (urls.length === 0) return [];
    const lists = splitUrlList(urls, {
      maxEncodedLength: this.maxUrlBytes - this.readUrlPrefixBytes(),
    });
    const outputs: Output<T>[] = [];
    for (const list of lists) {
      for (const output of await this.readList<T>(list)) outputs.push(output);
    }
    return outputs;
  }

  /**
   * Bytes of a read URL ahead of its url-list value — what the list
   * cannot use of `maxUrlBytes`. Measured the way the URL is sent;
   * a base URL that does not parse is left for the request to report.
   */
  private readUrlPrefixBytes(): number {
    const prefix = `${this.baseUrl}/api/v1/read?u=`;
    try {
      return new URL(prefix).href.length;
    } catch {
      return prefix.length;
    }
  }

  /** One read request: a list of locators that fits one URL. */
  private async readList<T>(urls: readonly string[]): Promise<Output<T>[]> {
    const u = encodeUrlList(urls);
    const response = await this.request(`/api/v1/read?u=${u}`, {
      method: "POST",
    }, "read");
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
      return (await this.codec.decodeReadResponse(response)) as Output<T>[];
    } catch (e) {
      throw new RequestError(
        "http",
        `read failed: ${e instanceof Error ? e.message : String(e)}`,
        { status: response.status, operation: "read" },
      );
    }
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
      response = await fetch(url, {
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
      const response = await this.request("/api/v1/status", {
        method: "GET",
      }, "status");

      if (!response.ok) {
        return {
          status: "unhealthy",
          message: `status check failed: HTTP ${response.status}`,
        };
      }
      return await response.json() as StatusResult;
    } catch (error) {
      return {
        status: "unhealthy",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
