# The b3nd HTTP binding — draft 0

**Status:** draft 0, 2026-12-18. Descriptive, not yet frozen.

This document says what goes on the wire when a b3nd node is reached over HTTP,
precisely enough that someone who has never seen this repository can write a
client or a node that interoperates with ours.

It was written from the code in this repository (`src/http/`, `src/codecs/`) at
`b3nd-move` 0.21.0 and then checked against a running node by a client written
from this text alone ([`conformance/pin.js`](../conformance/pin.js), which
imports nothing from b3nd). Where the code leaves a choice to the operator, the
document says so. Section 9 lists what is known to be missing.

The operations themselves (what `receive`, `read`, `observe` and `status` mean)
are defined in `b3nd-core`, `docs/protocol.md`. This document only maps them
onto HTTP.

The words MUST, SHOULD and MAY are used as in RFC 2119.

**About the examples.** URIs in this document look like
`mutable://open/notes/1`. To the binding that is only a string. `mutable` and
`open` come from conventions defined above this layer (an overwritable value,
writable by anyone); a node is free to accept or refuse any URI it likes, and
says which in `status().resources`.

## 1. Shape

A node exposes four routes under one base URL:

| Operation | Request                                         | Success response                 |
| --------- | ----------------------------------------------- | -------------------------------- |
| `status`  | `GET  /api/v1/status`                           | `application/json`               |
| `receive` | `POST /api/v1/receive?u=<url-list>` with a body | `application/json`               |
| `read`    | `POST /api/v1/read?u=<url-list>`, no body       | `application/octet-stream`       |
| `observe` | `POST /api/v1/observe?u=<url-list>`, no body    | `application/x-ndjson`, streamed |

There is no per-application route. Everything an application does goes through
these four.

A node MAY decline an operation. It then leaves the operation out of
`status().resources` and SHOULD answer its route with `501`.

The strings a caller sends (URIs for `receive`, locators for `read` and
`observe`) always travel in the `u` query parameter, never in the body. A proxy,
a gateway or an access rule can therefore decide on a request without parsing
its body.

## 2. Two framings

Both are length-prefixed and big-endian. Neither inspects what it carries.

### 2.1 bytes-list

```
bytes-list(lenSize) = slot × N           read until the buffer ends
slot                = <length: lenSize bytes, unsigned, big-endian><bytes>
```

`lenSize` is 2 (a slot holds at most 65,535 bytes) or 4 (at most 4,294,967,295
bytes). A zero-length slot is valid. A buffer that ends inside a length prefix
or inside a slot is malformed.

### 2.2 url-list

A url-list packs one or more strings into a single query-safe token.

```
url-list = base64url( bytes-list(2) of UTF-8(string) for each string )
```

`base64url` is RFC 4648 section 5 (`-` and `_` in place of `+` and `/`) with the
trailing `=` padding removed. The list MUST NOT be empty and no string in it may
be empty. Each string is at most 65,535 bytes of UTF-8. A node SHOULD refuse
more than 1,024 strings in one list. These are the format's ceilings. Proxies
commonly cap a whole URL near 8 KB, so a caller with many or long strings SHOULD
split them across requests.

Worked example, one URI:

```
string            mutable://open/notes/1
bytes-list(2)     00 16 6d 75 74 61 62 6c 65 3a 2f 2f 6f 70 65 6e
                  2f 6e 6f 74 65 73 2f 31
url-list          ABZtdXRhYmxlOi8vb3Blbi9ub3Rlcy8x
```

## 3. `status`

```
GET /api/v1/status
```

The response body is a JSON object:

| Field       | Type                                                          | Meaning                                                                      |
| ----------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `status`    | `"healthy"`, `"degraded"` or `"unhealthy"`                    | required                                                                     |
| `message`   | string                                                        | optional, human-readable                                                     |
| `schema`    | string[]                                                      | optional, names of what the node stores; opaque to callers                   |
| `fns`       | string[]                                                      | optional, read functions the node offers (see 8.2); `read` is the plain read |
| `resources` | `{ read?: string[], observe?: string[], receive?: string[] }` | optional, URI patterns served per operation                                  |
| `details`   | object                                                        | optional, free-form                                                          |
| `wire`      | `{ binding: string, codec?: string }`                         | optional, the binding and body codec this endpoint speaks (new in draft 0)   |

The HTTP status is `200` when `status` is `"healthy"` and `503` otherwise. The
body is the answer in both cases, so a client MUST parse it either way. An
operator MAY merge extra top-level fields into the object.

`resources` is the discovery surface. A client that wants to know where it may
write looks for a prefix under `receive`; one that wants live updates looks for
a prefix present under both `receive` and `observe`.

The entries are patterns, matched segment by segment as on `observe` (section
6): `**` alone means any URI, and `mutable://open/notes/**` means anything under
that path. A caller tests a URI against them as patterns; comparing them as
literal prefixes fails.

Example, from a node with one in-memory bytes store:

```json
{
  "status": "healthy",
  "schema": ["entity:bytes"],
  "fns": ["read", "ls", "count", "find"],
  "resources": { "read": ["**"], "observe": ["**"], "receive": ["**"] }
}
```

## 4. `receive`

```
POST /api/v1/receive?u=<url-list of URIs>
Content-Type: application/octet-stream

<bytes-list(4) of payloads>
```

The i-th payload in the body belongs to the i-th URI in `u`. The two counts MUST
match. Payloads are opaque bytes: the binding never parses them. An application
that works in JSON encodes each value to bytes once, at its own edge, and
decodes it again when it reads.

On success the response is `200` with a JSON array holding exactly one result
per output, in request order:

```json
[{ "accepted": true }, { "accepted": false, "error": "why not" }]
```

`accepted` is required. `error` is a string present when a node refuses an
output. `errorDetail` MAY carry a structured form. A `200` therefore does not
mean every output was accepted; the client MUST read each result.

**When the answer is given** is the operator's choice (`httpApi`'s `ack`
option). With `"pipeline"`, the default, a node answers once its programs have
accepted or refused each output; a rig hands the output to its stores after
that, so `accepted: true` does not yet mean stored. With `"settled"` the node
answers once every connection has answered, and `accepted: true` means every
connection the output went to accepted it.

**A second body form, for deletes.** The bytes-list cannot say "no payload". A
batch that deletes is sent as an outputs-frame (section 5) instead:

```
POST /api/v1/receive?u=<url-list of URIs>
Content-Type: application/vnd.b3nd.outputs-frame

<outputs-frame, one slot per output>
```

The frame's URIs MUST equal the `u` list, in order, so whatever decides on `u`
decides on what the body says. A slot under `flag = 1` is a payload to store. A
slot under `flag = 0` MUST be `null` (the JSON text `null`, or zero length),
which the `b3nd-save` stores read as a delete; any other JSON is malformed.

Taking this form is the operator's choice, because it lets a remote caller
remove outputs, which the bytes-only body never could
(`httpOutputsFrame({ deletes: true })`). A node that does not take it answers
`400`. The form is new in draft 0 and not in a release yet (section 9, gap 2).

Worked example, writing `{"text":"hi"}` to the URI above:

```
POST /api/v1/receive?u=ABZtdXRhYmxlOi8vb3Blbi9ub3Rlcy8x
body   00 00 00 0d 7b 22 74 65 78 74 22 3a 22 68 69 22 7d
→ 200  [{"accepted":true}]
```

## 5. `read`

```
POST /api/v1/read?u=<url-list of locators>
```

No request body. On success the response is `200`, `application/octet-stream`,
holding an **outputs-frame**: exactly one slot per locator, in request order.

```
outputs-frame = slot × N                 read until the buffer ends
slot          = <flag: 1 byte>
                <uri-length: 2 bytes, unsigned, big-endian><uri: UTF-8>
                <payload-length: 4 bytes, unsigned, big-endian><payload>
```

- The `uri` in each slot echoes the locator the caller sent, so results pair
  with requests by position or by lookup.
- `flag = 1`: the payload is raw bytes, delivered untouched.
- `flag = 0`: the payload is a UTF-8 JSON text. "Nothing" is the JSON text
  `null` from current nodes and a zero-length payload from older ones; a reader
  MUST accept both as `null`.
- Any other flag value is malformed.

A stored value that was written as bytes comes back under `flag = 1`. A value
the node computes (a listing, a count) comes back under `flag = 0`.

**Miss.** What "nothing is stored here" looks like is the executing node's
convention, carried in the payload. The bytes stores in `b3nd-save` answer a
miss with an absent payload, which arrives as `null` (`flag = 0`, zero length).
A stored empty value is different: `flag = 1`, zero length.

Worked example, reading the URI written above and one that does not exist:

```
POST /api/v1/read?u=<url-list of mutable://open/notes/1, mutable://open/notes/none>
→ 200
01 00 16 6d 75 74 61 62 6c 65 3a 2f 2f 6f 70 65 6e 2f 6e 6f 74 65 73 2f 31
   00 00 00 0d 7b 22 74 65 78 74 22 3a 22 68 69 22 7d
00 00 19 6d 75 74 61 62 6c 65 3a 2f 2f 6f 70 65 6e 2f 6e 6f 74 65 73 2f 6e
   6f 6e 65 00 00 00 00
```

## 6. `observe`

```
POST /api/v1/observe?u=<url-list of locators>
```

No request body. On success the response is `200` and stays open. Each line is
one JSON array of strings, terminated by `\n`: the batch of URIs that changed
and matched one of the caller's locators.

```
["mutable://open/notes/1"]
["mutable://open/notes/2","mutable://open/notes/3"]
```

A frame says _which_ URIs changed, never their content. The observer reads the
ones it cares about. A client MUST ignore any line that is not a JSON array of
strings.

The caller ends the subscription by closing the connection. A node SHOULD send
`X-Accel-Buffering: no` so reverse proxies do not buffer the stream.

Locators are patterns, matched segment by segment. `*` stands for exactly one
whole segment and a final `**` for one or more, so `<prefix>/*` matches URIs one
segment below the prefix and `<prefix>/**` matches at any depth below it, and
neither matches the prefix itself. A wildcard inside a segment (`no*`) matches
nothing. A bare prefix with no wildcard matches only that exact URI, so it never
fires for the things stored under it. Patterns on `observe` take no `fn=`.

A frame boundary carries no meaning: one `receive` of two outputs may arrive as
one frame or as two. The stream has no heartbeat, so a quiet subscription and a
dead connection look the same to the caller.

Each subscription holds one connection open for as long as it lasts. Browsers
allow about six HTTP/1.1 connections to one host, shared by every tab, so a page
that keeps one subscription per tab stalls when the sixth tab opens: the next
`read` never leaves the browser. Serve the node over HTTP/2, share one
subscription between tabs, or poll.

Nothing is replayed: a caller sees changes from the moment it subscribed.

## 7. Errors

Two channels, and they do not overlap.

**Refusals and domain results travel in the payload.** A node that refuses one
output says so in that output's result (section 4). A miss is a payload (section
5).

**Wire failures use the HTTP status with a plain-text body**, no envelope:

| Status | When                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------- |
| `400`  | missing or malformed `u`, body that does not frame, payload count that does not match the URI count |
| `404`  | no such route                                                                                       |
| `405`  | the path exists but not with that method; an `Allow` header lists the methods                       |
| `501`  | the node does not serve this operation                                                              |
| `500`  | anything the node threw while serving the call                                                      |

A locator the executing node rejects (for example a wildcard without a read
function, see 8.2) currently surfaces as `500`. See section 9.

A client MUST NOT report a wire failure as a refusal. A `400` or `500` on
`receive` means the call was not decided; it is not `accepted: false`.

## 8. What the binding leaves to others

### 8.1 Cross-origin requests

CORS is not part of the binding. An operator who wants browsers to reach the
node wraps the handler (`withCors` in this package; `--cors '*'` on `bnd node`).
The wrapper answers `OPTIONS` with `204`. It has to allow the `POST` method and
the `Content-Type` request header: `receive` sends `application/octet-stream`,
which makes browsers send a preflight.

### 8.2 Locators

The binding carries locators without reading them. Their grammar belongs to
whatever node executes the read. The stores in `b3nd-save` share one, advertised
in `status().fns`:

| Locator            | Answer                                       |
| ------------------ | -------------------------------------------- |
| `<uri>`            | the stored payload, or `null`                |
| `<prefix>?fn=ls`   | direct children of the prefix                |
| `<prefix>?fn=find` | everything under the prefix, any depth       |
| `…&format=uris`    | a JSON array of URIs instead of full outputs |

A listing answers in one slot under `flag = 0`. With `format=uris` the payload
is a JSON array of full URIs:

```
read  mutable://open/notes?fn=ls&format=uris
→     ["mutable://open/notes/1","mutable://open/notes/2"]
```

- A prefix with nothing under it answers `[]`, not `null`.
- End the prefix with `/`, on `ls` as on `find`. On `ls` the memory store
  accepts either form, and the SQLite store answers `[]` without the slash
  (section 9, gap 11).
- On `find` the slash matters for another reason: the `b3nd-save` stores match
  `find` by string prefix, so `find` on `notes/alice` also returns
  `notes/alice2/…` (section 9, gap 9).
- `ls` returns stored URIs exactly one segment below the prefix. It does not
  return the names of deeper segments: with `notes/1` and `notes/drafts/2`
  stored, `ls` on `notes` answers `notes/1` only. Use `find` to reach the rest.
- Order is not promised here. A caller that needs one sorts.
- Nothing here says how many URIs one listing may return. A node may cap it, and
  the cap is not announced.

On `read`, a locator containing a wildcard (`*`, `?` or `**`) MUST name its
function with `fn=`. This does not apply to `observe` (section 6).

To keep a list, write one URI per item and name it so that sorting gives the
order wanted, for example a timestamp and a random suffix. One URI holding the
whole list loses writes when two callers add at once.

The usual way to load everything under a prefix is two steps: list with
`format=uris`, then read the URIs. Section 9, gap 3, is why.

### 8.3 Identity, signatures, permissions

None are part of this binding. A node may require a header, a signed payload or
a payment before it accepts an output; it expresses the refusal as an
`accepted: false` result or an HTTP status. Protocols that define signing and
access live above this layer (`b3nd-canon`).

### 8.4 The body codec

The body shapes in sections 4 and 5 are those of the default codec,
`httpOutputsFrame`, which `bnd node` and every `b3nd-free` image use. The
package also ships `httpNdjson`. The codec is the operator's choice, and a
client has to be told which one a node speaks.

## 9. Known gaps

Observed on 2026-12-18 against two nodes on released packages: one run by `bnd`
0.5.1 (`b3nd-core` 0.26.1, `b3nd-save` 0.14.0 and the `b3nd-move` 0.20 line that
CLI pins), and the `b3nd-free` Cloudflare image on `b3nd-move` 0.21.0. The
conformance runner checks the ones it can see from outside (1, 2, 3, 4, 6, 9,
11, 12 and 13) and reports each as a gap, not a failure.

1. **A released node does not say which codec or version it speaks.** `status()`
   in `b3nd-move` 0.21.0 carries neither. From the next release `httpApi` adds
   `wire`, for example `{"binding":"b3nd-http/draft-0","codec":"outputs-frame"}`
   (section 3). The other transports do not yet.
2. **A released node cannot be sent a delete.** In process,
   `receive([[uri, null]])` deletes by convention. The bytes-list receive body
   carries bytes only, so `null` had no representation and a caller could not
   remove what it wrote. The frame form of the body (section 4) carries it, from
   the next release and when the operator turns it on; a released node answers
   it with `400`. A node does not announce whether it takes the frame form, so a
   caller finds out by sending one.
3. **Full-format listings corrupt byte payloads.** `?fn=ls` and `?fn=find`
   without `format=uris` return outputs nested inside one JSON slot, and each
   nested byte payload arrives as an index-keyed object (`{"0":123,"1":34,…}`).
   Use `format=uris` and read each URI.
4. **`fn=count` is advertised but answers nothing** through the bytes mapper:
   the result is a miss in process and `null` on the wire. Fixed for the next
   `b3nd-save` release.
5. **A miss is `undefined` in process and `null` on the wire.** Both mean
   absent; a caller comparing strictly sees a difference between the two
   surfaces.
6. **Grammar errors surface as `500`** in the released packages, although the
   caller caused them. From the next releases a node marks such an error with
   `code: "INVALID_URI"` and the HTTP dispatcher answers `400`.
7. **By default `accepted: true` does not mean stored.** A rig answers before
   its connections have, so a write a store then refuses still reads as
   accepted. From the next release an operator can choose `ack: "settled"`
   (section 4) on the HTTP transport. The default is unchanged, a caller cannot
   tell from the node which one it got, and nothing says whether a batch is
   applied as a whole.
8. **The reference client blurs the two error channels on `receive`.** On a
   non-2xx answer `HttpClient` returns `accepted: false` for every output
   instead of throwing, so a wire failure reads as a refusal.
9. **`find` treats its prefix as a string, not a path.** `find` on `notes/alice`
   returns `notes/alice2/1` as well as `notes/alice/1`. A caller that copies or
   exports "everything under a prefix" without a trailing slash takes its
   neighbour's outputs with it.
10. **A node's limits have no standard place.** A payload cap, a batch cap or an
    expiry can only go in the free-form `details`, so a caller learns of them by
    reading a key no document names, or by being refused. The demo node on
    b3nd.org puts them in `details.limits` as `payloadBytes`, `batch`,
    `locatorsPerRead` and `expiresAfterSeconds`; that is one node's choice, not
    a rule.
11. **Two stores disagree about `ls`.** Without a trailing slash on the prefix,
    the memory store lists the direct children and the SQLite store answers
    `[]`.
12. **Listings fail on Durable Object SQLite once the prefix reaches about 50
    bytes.** That platform caps the length of a `LIKE` pattern, and the SQLite
    store lists with one, so `ls`, `find` and `count` answer `500` ("LIKE or
    GLOB pattern too complex") for ordinary prefixes on the Cloudflare image.
    Observed under `wrangler dev`. A fix is on a `b3nd-save` branch, unreleased:
    the prefix is compared exactly instead of as a pattern.
13. **On the SQLite store a listing prefix ignores ASCII case.** `LIKE` folds
    case in SQLite, so a listing under `…/Alice/` also returns what is under
    `…/alice/`. The memory store compares exactly. The same unreleased fix
    closes this.

## 10. Checking a node

```
deno run --allow-net conformance/run.ts http://127.0.0.1:9942
```

See [`conformance/README.md`](../conformance/README.md).
