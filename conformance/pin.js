// pin.js — a b3nd client written from the protocol document alone.
//
// No dependencies, no build step. An ES module that runs unchanged in a
// browser (served over http, not opened from file://), in Deno and in
// Node 20+. It exists for two reasons:
//
//   1. to show the whole client side of the HTTP binding fits on a page;
//   2. to be the independent second reading of the wire that the
//      conformance runner (./run.ts) checks real nodes against.
//
// It does NOT import @bandeira-tech/b3nd-*. If this file and the
// reference implementation ever disagree, one of them is wrong about
// docs/http-binding.md, and that is the finding.
//
// A node is anything with four functions:
//
//   receive(outputs)          -> Promise<{accepted, error?}[]>   (a null payload deletes)
//   read(locators)            -> Promise<[locator, payload][]>
//   observe(locators, signal) -> AsyncIterable<string[]>
//   status()                  -> Promise<{status, ...}>
//
// and an output is always [uri, payload].

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

// ── framing ─────────────────────────────────────────────────────────

/** bytes-list: <length, big-endian, lenSize bytes><slot bytes> × N */
export function encodeBytesList(slots, lenSize) {
  const max = lenSize === 2 ? 0xffff : 0xffffffff;
  let total = 0;
  for (const s of slots) {
    if (s.length > max) throw new RangeError(`slot exceeds ${max} bytes`);
    total += lenSize + s.length;
  }
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  let off = 0;
  for (const s of slots) {
    if (lenSize === 2) view.setUint16(off, s.length, false);
    else view.setUint32(off, s.length, false);
    off += lenSize;
    buf.set(s, off);
    off += s.length;
  }
  return buf;
}

/** url-list: unpadded url-safe base64 of bytes-list(lenSize 2) of UTF-8 strings. */
export function encodeUrlList(urls) {
  if (urls.length === 0) throw new TypeError("URL list must be non-empty");
  const bytes = encodeBytesList(urls.map((u) => te.encode(u)), 2);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * outputs-frame: slot × N, read to the end of the buffer.
 *   slot = <flag u8><uri-len u16 BE><uri utf8><payload-len u32 BE><payload>
 *   flag 1 → payload is raw bytes
 *   flag 0 → payload is UTF-8 JSON; a zero-length payload means null
 */
export function decodeOutputsFrame(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = [];
  let off = 0;
  const need = (n, what) => {
    if (off + n > buf.length) throw new TypeError(`Truncated ${what}`);
  };
  while (off < buf.length) {
    const flag = buf[off];
    off += 1;
    if (flag !== 0 && flag !== 1) {
      throw new TypeError(`Invalid slot flag: ${flag}`);
    }
    need(2, "URI length");
    const uriLen = view.getUint16(off, false);
    off += 2;
    if (uriLen === 0) throw new TypeError("Empty URI in slot");
    need(uriLen, "URI body");
    const uri = td.decode(buf.subarray(off, off + uriLen));
    off += uriLen;
    need(4, "payload length");
    const len = view.getUint32(off, false);
    off += 4;
    need(len, "payload body");
    const bytes = buf.subarray(off, off + len);
    off += len;
    out.push([
      uri,
      flag === 1 ? bytes : len === 0 ? null : JSON.parse(td.decode(bytes)),
    ]);
  }
  return out;
}

/** The receive body form that can carry a delete (binding, section 4). */
export const OUTPUTS_FRAME_TYPE = "application/vnd.b3nd.outputs-frame";

/** Inverse of decodeOutputsFrame, for bytes and null payloads. */
export function encodeOutputsFrame(outputs) {
  const parts = outputs.map(([uri, payload]) => ({
    flag: payload instanceof Uint8Array ? 1 : 0,
    u: te.encode(uri),
    p: payload instanceof Uint8Array
      ? payload
      : te.encode(JSON.stringify(payload ?? null)),
  }));
  const total = parts.reduce((n, { u, p }) => n + 7 + u.length + p.length, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  let off = 0;
  for (const { flag, u, p } of parts) {
    buf[off] = flag;
    view.setUint16(off + 1, u.length, false);
    buf.set(u, off + 3);
    view.setUint32(off + 3 + u.length, p.length, false);
    buf.set(p, off + 7 + u.length);
    off += 7 + u.length + p.length;
  }
  return buf;
}

// ── payload helpers (the app's edge, not the wire's) ────────────────

/** The wire carries bytes. Apps that speak JSON encode once, here. */
export const toBytes = (value) =>
  value instanceof Uint8Array ? value : te.encode(JSON.stringify(value));

/** Inverse of toBytes for JSON apps. A miss (null) stays null. */
export const fromBytes = (payload) =>
  payload instanceof Uint8Array ? JSON.parse(td.decode(payload)) : payload;

// ── patterns ────────────────────────────────────────────────────────

/**
 * Does `pattern` cover `uri`? Patterns are matched segment by segment:
 * `*` stands for exactly one whole segment, and a final `**` for one or
 * more. `**` alone covers everything. A wildcard inside a segment (`no*`)
 * matches nothing, and a wildcard never stands for an empty segment, so a
 * uri ending in `/` is not covered. This is what the reference nodes do on
 * `observe`, and how the entries of `status().resources` are read.
 *
 * It takes a uri. To ask about a listing prefix, ask about a uri under it.
 */
export function matches(pattern, uri) {
  if (pattern === "**") return true;
  const want = pattern.split("/");
  const have = uri.split("?")[0].split("/");
  for (let i = 0; i < want.length; i++) {
    if (want[i] === "**") {
      return i === want.length - 1 && have.length > i &&
        have.slice(i).every((segment) => segment !== "");
    }
    if (i >= have.length) return false;
    if (want[i] === "*" ? have[i] === "" : want[i] !== have[i]) return false;
  }
  return want.length === have.length;
}

/** Does any of a node's patterns for one operation cover `uri`? */
export const serves = (patterns, uri) =>
  Array.isArray(patterns) && patterns.some((pattern) => matches(pattern, uri));

// ── a node reached over HTTP ────────────────────────────────────────

export function httpPin(baseUrl, options = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...a) => fetch(...a));
  const headers = options.headers ?? {};

  return {
    url: base,

    async status() {
      const res = await doFetch(`${base}/api/v1/status`, { headers });
      // 200 when healthy, 503 otherwise; the body is the answer either way.
      return await res.json();
    },

    async receive(outputs) {
      if (outputs.length === 0) return [];
      for (const [uri, payload] of outputs) {
        if (typeof uri !== "string" || uri === "") {
          throw new TypeError("Output URI must be a non-empty string");
        }
        if (payload !== null && !(payload instanceof Uint8Array)) {
          throw new TypeError("Payload must be bytes, or null to delete");
        }
      }
      const u = encodeUrlList(outputs.map(([uri]) => uri));
      // Bytes travel as a bytes-list. That form cannot say "no payload",
      // so a batch that deletes travels as an outputs-frame instead.
      const deletes = outputs.some(([, payload]) => payload === null);
      const res = await doFetch(`${base}/api/v1/receive?u=${u}`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": deletes
            ? OUTPUTS_FRAME_TYPE
            : "application/octet-stream",
        },
        body: deletes
          ? encodeOutputsFrame(outputs)
          : encodeBytesList(outputs.map(([, payload]) => payload), 4),
      });
      if (!res.ok) {
        // A wire failure is not a refusal: the call was never decided.
        throw new Error(
          `receive failed: HTTP ${res.status} ${await res.text()}`,
        );
      }
      return await res.json();
    },

    async read(locators) {
      if (locators.length === 0) return [];
      const u = encodeUrlList(locators);
      const res = await doFetch(`${base}/api/v1/read?u=${u}`, {
        method: "POST",
        headers,
      });
      if (!res.ok) {
        throw new Error(`read failed: HTTP ${res.status} ${await res.text()}`);
      }
      return decodeOutputsFrame(new Uint8Array(await res.arrayBuffer()));
    },

    async *observe(locators, signal) {
      if (locators.length === 0) return;
      const u = encodeUrlList(locators);
      let res;
      try {
        res = await doFetch(`${base}/api/v1/observe?u=${u}`, {
          method: "POST",
          headers,
          signal,
        });
      } catch (e) {
        if (signal?.aborted) return;
        throw e;
      }
      if (!res.ok) {
        throw new Error(
          `observe failed: HTTP ${res.status} ${await res.text()}`,
        );
      }
      const reader = res.body.getReader();
      const lines = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          let chunk;
          try {
            chunk = await reader.read();
          } catch (e) {
            if (signal?.aborted) return;
            throw e;
          }
          if (chunk.done) return;
          buffer += lines.decode(chunk.value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let frame;
            try {
              frame = JSON.parse(line);
            } catch {
              continue;
            }
            // One frame = the batch of uris that fired. Anything else on
            // the stream is not a frame and is skipped.
            if (
              Array.isArray(frame) && frame.every((x) => typeof x === "string")
            ) {
              yield frame;
            }
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    },
  };
}
