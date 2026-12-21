/**
 * @module
 * URL-list framer — packs / unpacks a list of URL-shaped strings
 * into a single url-safe-base64 string, suitable for a wire
 * envelope's routing slot (today: the `?u=` query parameter on the
 * batch HTTP routes).
 *
 * "URL" here is the superset string shape: a URI (specific
 * resource identifier, as `receive` sends) is a degenerate URL,
 * and a locator carrying higher-order info (patterns, listings,
 * queries — as `read` and `observe` send) is the full URL form.
 * The move layer doesn't interpret either; this codec just frames
 * the bytes for transit. Consumers decide what the strings mean.
 *
 * This is a thin wrapper over `./bytes-list.ts`: encode UTF-8 bytes
 * for each entry, frame them at `lenSize: 2` (URL-shaped strings
 * are short — 64 KiB each is plenty), wrap the result in url-safe
 * base64 so the bytes survive transit inside a URL.
 *
 *   buf  = bytesList(UTF8(url) for each url, lenSize: 2)
 *   wire = url-safe base64 of `buf`, unpadded
 *
 * Why one combined `?u=` (vs. repeated `?u=&u=`): less overhead per
 * URL (no repeated `&u=` keying, no percent-encoding of URL scheme
 * separators), and the base64 hides arbitrary URL bytes from query
 * parsers that might choke on unusual content.
 *
 * One list has two ceilings: the envelope's (a URL is only allowed to
 * be so long — see `../http/README.md`) and the decoder's (at most
 * `URL_LIST_MAX_COUNT` entries by default). `splitUrlList` cuts a long
 * list into consecutive lists that each stay under both.
 */

import {
  type BytesListOptions,
  decodeBytesList,
  encodeBytesList,
} from "./bytes-list.ts";

const URLSAFE_TO_STD: Record<string, string> = { "-": "+", "_": "/" };
const STD_TO_URLSAFE: Record<string, string> = { "+": "-", "/": "_" };

function toUrlsafeB64(bytes: Uint8Array): string {
  // Build a binary string in chunks to avoid blowing the call stack
  // for large inputs (apply spreads its argument list).
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/[+/=]/g, (c) => c === "=" ? "" : STD_TO_URLSAFE[c]);
}

function fromUrlsafeB64(s: string): Uint8Array {
  const std = s.replace(/[-_]/g, (c) => URLSAFE_TO_STD[c]);
  const pad = std.length % 4 === 0 ? "" : "=".repeat(4 - (std.length % 4));
  const bin = atob(std + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Encode a non-empty list of URLs into the wire string.
 *
 * Throws `TypeError` for empty / non-string entries — invariants
 * the caller is expected to uphold. Throws `RangeError` if any
 * URL's UTF-8 encoding exceeds 65535 bytes (the `bytes-list`
 * u16 ceiling).
 */
export function encodeUrlList(urls: readonly string[]): string {
  if (urls.length === 0) throw new TypeError("URL list must be non-empty");
  const enc = new TextEncoder();
  const slots: Uint8Array[] = [];
  for (const url of urls) slots.push(utf8Slot(enc, url));
  return toUrlsafeB64(encodeBytesList(slots, { lenSize: 2 }));
}

/** One entry's UTF-8 bytes, or the `TypeError` every list raises for it. */
function utf8Slot(enc: TextEncoder, url: string): Uint8Array {
  if (typeof url !== "string" || url.length === 0) {
    throw new TypeError("URL must be a non-empty string");
  }
  return enc.encode(url);
}

/**
 * Most URLs `decodeUrlList` takes from one list unless told otherwise.
 * Deployed servers decode `?u=` with that default, so a sender keeps
 * each list at or under this count for any of them to answer.
 */
export const URL_LIST_MAX_COUNT = 1024;

/** Bytes one URL adds to the framed list: its u16 length prefix. */
const SLOT_PREFIX_BYTES = 2;
/** Longest URL the u16 length prefix can describe. */
const URL_MAX_BYTES = 0xffff;

export interface SplitUrlListOptions {
  /**
   * Longest wire string one list may encode to, in characters (they
   * are ASCII, so also bytes): what the envelope has left for its
   * `?u=` value. `Infinity` splits by count alone.
   */
  maxEncodedLength: number;
  /** Most URLs per list. Default `URL_LIST_MAX_COUNT` (1024). */
  maxCount?: number;
}

/**
 * Split `urls` into consecutive lists that each fit an envelope:
 * `encodeUrlList` of a list is at most `maxEncodedLength` characters,
 * and a list holds at most `maxCount` URLs. Order is kept — the lists
 * joined end to end are `urls` — and each list is filled before the
 * next one starts, so the split is as few lists as that order allows.
 *
 * The size is counted in encoded bytes, not URLs: a locator carrying a
 * search term or a cursor takes the room of several plain ones.
 *
 * A URL too long to fit the budget by itself gets a list of its own.
 * Nothing is dropped or refused for size here; whoever sends the lists
 * learns from the other end whether it took that one.
 *
 * Throws what `encodeUrlList` would for the same input, before
 * returning anything: `TypeError` for an empty or non-string entry,
 * `RangeError` for a URL over 65535 bytes. An empty `urls` splits into
 * no lists.
 */
export function splitUrlList(
  urls: readonly string[],
  options: SplitUrlListOptions,
): string[][] {
  const maxCount = options.maxCount ?? URL_LIST_MAX_COUNT;
  // Unpadded base64 spends 4 characters on every 3 bytes and 2 or 3 on
  // a remainder of 1 or 2, so `n` characters hold `floor(3n / 4)` bytes.
  const maxBytes = Math.floor(options.maxEncodedLength * 3 / 4);
  const enc = new TextEncoder();
  const lists: string[][] = [];
  let list: string[] = [];
  let bytes = 0;
  for (const url of urls) {
    const size = utf8Slot(enc, url).length;
    // No list can carry this one. Refuse it in the encoder's own
    // words, before a caller has sent the lists ahead of it.
    if (size > URL_MAX_BYTES) encodeUrlList([url]);
    const framed = SLOT_PREFIX_BYTES + size;
    if (
      list.length > 0 &&
      (list.length >= maxCount || bytes + framed > maxBytes)
    ) {
      lists.push(list);
      list = [];
      bytes = 0;
    }
    list.push(url);
    bytes += framed;
  }
  if (list.length > 0) lists.push(list);
  return lists;
}

export interface DecodeUrlListOptions {
  /** Hard cap on URLs per request. Default `1024`. */
  maxCount?: number;
}

/**
 * Decode a url-list wire string back into the URL array.
 *
 * Throws on malformed input (bad base64, truncated frame, count
 * over `maxCount`, invalid UTF-8). The route layer catches these
 * as `BadRequest`.
 */
export function decodeUrlList(
  param: string,
  options?: DecodeUrlListOptions,
): string[] {
  let buf: Uint8Array;
  try {
    buf = fromUrlsafeB64(param);
  } catch {
    throw new TypeError("Malformed url-list base64");
  }
  const opts: BytesListOptions = { lenSize: 2 };
  if (options?.maxCount !== undefined) opts.maxCount = options.maxCount;
  const slots = decodeBytesList(buf, opts);
  if (slots.length === 0) throw new TypeError("URL list is empty");
  const dec = new TextDecoder("utf-8", { fatal: true });
  const urls: string[] = [];
  for (const slot of slots) {
    if (slot.length === 0) throw new TypeError("Empty URL in list");
    let url: string;
    try {
      url = dec.decode(slot);
    } catch {
      throw new TypeError("Invalid UTF-8 in URL");
    }
    urls.push(url);
  }
  return urls;
}
