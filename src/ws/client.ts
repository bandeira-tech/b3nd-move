/**
 * WebSocketClient - WebSocket implementation of ProtocolInterfaceNode
 *
 * Connects to B3nd WebSocket servers and forwards operations.
 * Handles reconnection and connection pooling.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { RequestError, TimeoutError, TransportError } from "../errors.ts";
import type { WsBatchCodec } from "./codec.ts";

/**
 * Pre-send hook for WebSocket frames. Receives the envelope about to
 * go on the wire; mutate fields in place (sign, stamp, etc.).
 */
export type WebSocketPreSend = (
  envelope: Record<string, unknown>,
) => void | Promise<void>;

/** Configuration for `WebSocketClient`. */
export interface WebSocketClientConfig {
  /**
   * WebSocket server URL. Pass a function to compute the URL fresh per
   * handshake — useful when an auth token in the query string rotates.
   */
  url: string | (() => string | Promise<string>);
  /**
   * Codec that owns read/receive request encoding and response decoding.
   * Must match the codec passed to `wsApi` on the server side.
   */
  codec: WsBatchCodec;
  /**
   * Pre-send hook. Runs before every outbound frame; mutate the
   * envelope object in place. Compose by chaining function calls
   * inside the hook.
   */
  preSend?: WebSocketPreSend;
  /** Optional reconnection configuration. */
  reconnect?: {
    enabled: boolean;
    maxAttempts?: number;
    interval?: number;
    backoff?: "linear" | "exponential";
  };
  /** Request timeout in milliseconds (default: 30000). */
  timeout?: number;
}

/** WebSocket request envelope sent by `WebSocketClient`. */
export interface WebSocketRequest {
  id: string;
  type: "receive" | "read" | "observe" | "observe-cancel" | "status";
  payload: unknown;
  /**
   * Response shapes the client decodes beyond today's, as a media range
   * (`WsBatchCodec.accept`). Sent on `read` only when the codec sets it.
   */
  accept?: string;
}

/** WebSocket response envelope returned to `WebSocketClient`. */
export interface WebSocketResponse {
  id: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export class WebSocketClient implements ProtocolInterfaceNode {
  private config: WebSocketClientConfig;
  private codec: WsBatchCodec;
  private preSend: WebSocketPreSend | undefined;
  private ws: WebSocket | null = null;
  private connected = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRequests = new Map<string, {
    resolve: (value: WebSocketResponse) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  // Active observe subscriptions. The server pushes
  // `{ id, success: true, data: string[] }` per batch and
  // `{ id, success: true, data: null }` to signal end-of-stream.
  // Cancel: client sends `{ type: "observe-cancel" }`.
  private subscriptions = new Map<
    string,
    (frame: readonly string[] | null) => void
  >();
  private messageHandler = this.handleMessage.bind(this);
  private closeHandler = this.handleClose.bind(this);
  private errorHandler = this.handleError.bind(this);

  constructor(config: WebSocketClientConfig) {
    this.config = {
      timeout: 30000,
      ...config,
      reconnect: {
        enabled: true,
        maxAttempts: 5,
        interval: 1000,
        backoff: "exponential",
        ...config.reconnect,
      },
    };
    this.codec = config.codec;
    this.preSend = config.preSend;
  }

  /**
   * Ensure WebSocket connection is established
   */
  private ensureConnected(): Promise<void> {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }

    if (this.ws?.readyState === WebSocket.CONNECTING) {
      // Wait for connection to complete
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(
              new TimeoutError("ws", this.config.timeout!, "connect"),
            ),
          this.config.timeout,
        );

        const checkConnection = () => {
          if (this.connected) {
            clearTimeout(timeout);
            resolve();
          } else if (
            this.ws?.readyState === WebSocket.CLOSED ||
            this.ws?.readyState === WebSocket.CLOSING
          ) {
            clearTimeout(timeout);
            reject(new TransportError("ws", "connection failed"));
          } else {
            setTimeout(checkConnection, 100);
          }
        };
        checkConnection();
      });
    }

    return this.connect();
  }

  /**
   * Establish WebSocket connection
   */
  private async connect(): Promise<void> {
    const urlSource = this.config.url;
    const resolvedUrl = typeof urlSource === "function"
      ? await urlSource()
      : urlSource;

    return new Promise<void>((resolve, reject) => {
      try {
        this.ws = new WebSocket(resolvedUrl);
        this.ws.addEventListener("open", () => {
          this.connected = true;
          this.reconnectAttempts = 0;
          resolve();
        });
        this.ws.addEventListener("message", this.messageHandler);
        this.ws.addEventListener("close", this.closeHandler);
        this.ws.addEventListener("error", this.errorHandler);

        const timeout = setTimeout(() => {
          this.ws?.close();
          reject(new TimeoutError("ws", this.config.timeout!, "connect"));
        }, this.config.timeout);

        // Clean up timeout on successful connection
        this.ws.addEventListener("open", () => clearTimeout(timeout), {
          once: true,
        });
      } catch (error) {
        reject(
          new TransportError(
            "ws",
            error instanceof Error ? error.message : String(error),
            { cause: error },
          ),
        );
      }
    });
  }

  /**
   * Handle WebSocket messages
   */
  private handleMessage(event: MessageEvent) {
    try {
      const response: WebSocketResponse = JSON.parse(event.data);

      // Observe subscription: keep routing frames with the same id to
      // its callback until the server signals end-of-stream with
      // `data: null`.
      const sub = this.subscriptions.get(response.id);
      if (sub) {
        if (!response.success) {
          this.subscriptions.delete(response.id);
          sub(null);
          return;
        }
        if (response.data === null) {
          this.subscriptions.delete(response.id);
          sub(null);
        } else {
          sub(response.data as readonly string[]);
        }
        return;
      }

      const pending = this.pendingRequests.get(response.id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(response.id);
        pending.resolve(response);
      }
    } catch (error) {
      console.error("Failed to parse WebSocket message:", error);
    }
  }

  /**
   * Handle WebSocket close
   */
  private handleClose() {
    this.connected = false;
    this.cleanupPendingRequests(
      new TransportError("ws", "connection closed"),
    );

    if (
      this.config.reconnect?.enabled &&
      this.reconnectAttempts < (this.config.reconnect.maxAttempts || 5)
    ) {
      this.scheduleReconnect();
    }
  }

  /**
   * Handle WebSocket errors
   */
  private handleError(_error: Event) {
    this.connected = false;
    this.cleanupPendingRequests(new TransportError("ws", "socket error"));
  }

  /**
   * Schedule reconnection attempt
   */
  private scheduleReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    const delay = this.config.reconnect?.backoff === "exponential"
      ? (this.config.reconnect.interval || 1000) *
        Math.pow(2, this.reconnectAttempts)
      : this.config.reconnect?.interval || 1000;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectAttempts++;
      this.connect().catch(() => {
        // Connection failed, will retry if attempts remain
      });
    }, delay);
  }

  /**
   * Cleanup pending requests and subscriptions with error.
   */
  private cleanupPendingRequests(error: Error) {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    // Tear down active observe subscriptions.
    for (const sub of this.subscriptions.values()) {
      sub(null);
    }
    this.subscriptions.clear();
  }

  /**
   * Send request and wait for response
   */
  private async sendRequest<T>(
    type: WebSocketRequest["type"],
    payload: unknown,
    accept?: string,
  ): Promise<T> {
    await this.ensureConnected();

    const id = crypto.randomUUID();
    const envelope: Record<string, unknown> = { id, type, payload };
    if (accept) envelope.accept = accept;
    if (this.preSend) await this.preSend(envelope);

    return new Promise<T>((resolve, reject) => {
      const requestId = envelope.id as string;

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new TimeoutError("ws", this.config.timeout!, type));
      }, this.config.timeout);

      this.pendingRequests.set(requestId, {
        resolve: (response) => {
          if (response.success) {
            resolve(response.data as T);
          } else {
            reject(
              new RequestError("ws", response.error || "request failed", {
                body: response.error,
                operation: type,
              }),
            );
          }
        },
        reject,
        timeout,
      });

      try {
        this.ws?.send(JSON.stringify(envelope));
      } catch (error) {
        this.pendingRequests.delete(requestId);
        clearTimeout(timeout);
        reject(
          new TransportError(
            "ws",
            error instanceof Error ? error.message : String(error),
            { cause: error },
          ),
        );
      }
    });
  }

  /**
   * Receive a batch of outputs (unified interface).
   * Sends a "receive" frame with the codec-encoded payload.
   * @param msgs - Array of `Output` tuples [uri, payload]
   * @returns ReceiveResult[] — one result per output
   */
  async receive(msgs: Output[]): Promise<ReceiveResult[]> {
    try {
      const payload = this.codec.encodeReceiveRequest(msgs);
      const data = await this.sendRequest<unknown>("receive", payload);
      return this.codec.decodeReceiveResponse(data);
    } catch (error) {
      // On transport error, return error for every message in the batch
      const errorMsg = error instanceof Error ? error.message : String(error);
      return msgs.map(() => ({
        accepted: false,
        error: errorMsg,
      }));
    }
  }

  async read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    if (urls.length === 0) return [];
    const payload = this.codec.encodeReadRequest(urls);
    // The codec may ask for a richer response shape it can decode; a
    // server that does not know the ask answers as before.
    const accept = this.codec.accept;
    const data = await this.sendRequest<unknown>("read", payload, accept);
    // Payloads pass through as JSON-parsed values. Content semantics
    // (miss representation, binary encoding, etc.) are the caller's
    // concern — opt in via content codecs like
    // `@bandeira-tech/b3nd-canon/binary` if you need them.
    return this.codec.decodeReadResponse(data, { accept }) as Output<T>[];
  }

  async *observe(
    urls: string[],
    signal: AbortSignal,
  ): AsyncIterable<readonly string[]> {
    if (urls.length === 0) return;
    await this.ensureConnected();

    const id = crypto.randomUUID();
    const queue: (readonly string[])[] = [];
    let wake: (() => void) | null = null;
    let ended = false;

    this.subscriptions.set(id, (frame) => {
      if (frame === null) {
        ended = true;
      } else {
        queue.push(frame);
      }
      const w = wake;
      if (w) {
        wake = null;
        w();
      }
    });

    const onAbort = async () => {
      try {
        const cancelEnvelope: Record<string, unknown> = {
          id,
          type: "observe-cancel",
          payload: {},
        };
        if (this.preSend) await this.preSend(cancelEnvelope);
        this.ws?.send(JSON.stringify(cancelEnvelope));
      } catch {
        // Ignore — connection may already be closed.
      }
      this.subscriptions.delete(id);
      const w = wake;
      if (w) {
        wake = null;
        w();
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const openEnvelope: Record<string, unknown> = {
        id,
        type: "observe",
        payload: { urls },
      };
      if (this.preSend) await this.preSend(openEnvelope);
      this.ws!.send(JSON.stringify(openEnvelope));
      while (true) {
        while (queue.length > 0) yield queue.shift()!;
        if (signal.aborted || ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.subscriptions.delete(id);
    }
  }

  async status(): Promise<StatusResult> {
    try {
      const result = await this.sendRequest<StatusResult>("status", {});
      return result;
    } catch (error) {
      return {
        status: "unhealthy",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
