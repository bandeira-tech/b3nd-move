# Reaching a node over MCP — what happens today

**Status:** observations, 2026-12-18. Not a specification. The HTTP binding is
written down in [`http-binding.md`](./http-binding.md); the MCP transport is not
yet, and this page records how it behaves so the gaps are known before it is.

Observed with `bnd` 0.5.1 (`b3nd-move` MCP transport, `mcpTextJsonStringify`
codec), driven by a plain MCP client over stdio.

## What an assistant gets

`bnd node --rig <rig> --mcp` turns any rig into an MCP server named `bnd` with
three tools:

| Tool           | Arguments                         | Answer (one text block of JSON)       |
| -------------- | --------------------------------- | ------------------------------------- |
| `b3nd_status`  | none                              | the node's `status()`                 |
| `b3nd_read`    | `urls`: string[]                  | `[{ "uri": …, "payload": … }, …]`     |
| `b3nd_receive` | `messages`: `[[uri, payload], …]` | `[{ "uri": …, "accepted": true }, …]` |

There is no tool for `observe`. A rig's programs are listed as MCP resources.

## Two gaps against a standard bytes node

Every `b3nd-free` image, and `conformance/node.rig.ts`, is a bytes node: it
stores each payload as opaque bytes. Assistants speak JSON. Today the two do not
meet.

1. **Stored bytes arrive as index-keyed objects.** A note a web app wrote as the
   bytes of `{"text":"hi"}` reaches the assistant as
   `{"0":123,"1":34,"2":116,…}`: one JSON key per byte. It is unreadable and
   costs a token or more per byte.
2. **A JSON write is acknowledged and not stored.** `b3nd_receive` with a JSON
   payload answers `accepted: true`, and a read of the same URI then finds
   nothing. Directly on a bytes rig the payload never becomes bytes; through an
   `HttpClient` hop the client refuses the non-bytes payload, and the refusal is
   lost because the rig acknowledges before its connections have answered.

The second is the false acknowledgement described in the protocol document,
section 8, item 2, showing up in the most ordinary composition there is: an
assistant writing a note.

## A rig that closes both, with the released packages

[`conformance/assistant.rig.ts`](../conformance/assistant.rig.ts) is a client of
a node that is already running. It encodes a JSON value to bytes once on the way
in, decodes bytes that hold JSON on the way out, and returns other bytes as
`{ "$bytes": "<base64>" }`. It is a plain object with the four operations, not a
`Rig`, so `accepted` is the node's own answer after the round trip.

```sh
B3ND_NODE=http://127.0.0.1:9942 bnd node --rig conformance/assistant.rig.ts --mcp
```

As an MCP server entry in an assistant's configuration:

```json
{
  "mcpServers": {
    "b3nd": {
      "command": "bnd",
      "args": ["node", "--rig", "conformance/assistant.rig.ts", "--mcp"],
      "env": { "B3ND_NODE": "http://127.0.0.1:9942" }
    }
  }
}
```

Checked on 2026-12-18 against the reference node and against a node written from
the binding document: an assistant wrote a note, read it back as JSON, listed
the prefix, read a note another client had written, and got the node's own
refusal for a URI the node does not accept.

## What the transport now offers (unreleased)

Both gaps have an answer on this branch, for operators who build their own MCP
server from this package. `bnd` does not use them yet: it pins the released
`b3nd-move`.

- **`mcpJsonOverBytes()`** (`./codecs/mcp`): the same translation as the rig
  above, at the transport's edge. A JSON payload is stored as its JSON bytes,
  stored JSON bytes are read back as JSON, other bytes as
  `{ "$bytes": "<base64>" }`, and an explicit `null` is handed on as `null` (a
  message with no payload is refused); what a node makes of it is that node's
  agreement with its callers. It gives up byte identity; `mcpResourcePerSlot`
  keeps it.
- **`ack: "settled"`** on `buildMcpServer` / `mcpHttpApi`: `b3nd_receive`
  answers once every connection has answered, so `accepted: true` means stored.
  The wait is bounded, 30 seconds by default; past it an output is answered
  `accepted: false` with a reason, never a false yes.

```ts
mcpHttpApi(rig, { codec: mcpJsonOverBytes(), ack: "settled" });
```

`src/mcp/http/assistant.test.ts` runs an assistant against a bytes node three
ways: the released behaviour (told accepted, nothing stored), `ack: "settled"`
alone (told the truth), and both together (writes and reads as JSON).

## Still open

- No tool for `observe`: an assistant polls.
- `bnd node --mcp` needs a way to choose the codec and the acknowledgement.
- Which acknowledgement should be the default is a protocol question, not MCP's
  alone.
