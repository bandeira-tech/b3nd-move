# Conformance

A few small files that let anyone check a b3nd node from the outside, and that
double as proof the wire is small enough to reimplement.

| File                                     | What it is                                                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pin.js`](./pin.js)                     | A client for the HTTP binding with no dependencies and no b3nd imports. About 200 lines. Runs in a browser, Deno and Node 20+. Written from [`docs/http-binding.md`](../docs/http-binding.md). |
| [`run.ts`](./run.ts)                     | The black-box runner. Talks to a node only through `pin.js` and raw `fetch`.                                                                                                                   |
| [`node.rig.ts`](./node.rig.ts)           | The smallest standard node: one in-memory bytes store behind the three verbs. Something to run the runner against.                                                                             |
| [`assistant.rig.ts`](./assistant.rig.ts) | A node as an assistant sees it: a client of a running node with JSON at its edge, for `bnd node --mcp`. See [`docs/mcp-notes.md`](../docs/mcp-notes.md).                                       |

## Check a node

```sh
deno run --allow-net conformance/run.ts https://your-node.example
# or, inside this repository:
deno task conformance https://your-node.example
```

Start a local one first if you have none:

```sh
deno install --global -A -n bnd jsr:@bandeira-tech/b3nd-cli
bnd node --rig conformance/node.rig.ts --http=127.0.0.1:9942 --cors '*'
deno run --allow-net conformance/run.ts http://127.0.0.1:9942
```

The runner writes only under `<prefix>/<random run id>/`. The default prefix is
`mutable://open/b3nd-conformance`; pass `--prefix <uri>` if your node accepts
writes somewhere else. It leaves its outputs behind. Pass `--json` for machine
output.

## Reading the result

| Kind      | Meaning                                                                                                    | A failure           |
| --------- | ---------------------------------------------------------------------------------------------------------- | ------------------- |
| `must`    | The binding document says MUST.                                                                            | exits 1             |
| `profile` | The listing grammar shared by the `b3nd-save` stores. Skipped when `status().fns` does not advertise it.   | exits 1             |
| `gap`     | A known gap from section 9 of the binding document. `open` while it reproduces, `closed` once it does not. | never fails the run |

The gap checks exist so the document and the code cannot drift apart quietly.
When a gap reads `closed`, the fix has landed and section 9 is out of date.

Results on 2026-12-18, one line per node:

| Node                                                                        | Result                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `node.rig.ts` run by `bnd` 0.5.1: released packages, memory store           | must 12/12 · profile 4/4 · gaps 5 open, 3 closed             |
| the `b3nd-free` Cloudflare image on current releases, Durable Object SQLite | must 12/12 · profile 4/4 · gaps 8 open, 0 closed             |
| a node written from the document alone (one file over SQLite, no `observe`) | must 11/11 (1 skipped) · profile 4/4 · gaps 1 open, 7 closed |

The released packages are `b3nd-core` 0.26.1 and `b3nd-save` 0.14.0, with
`b3nd-move` 0.21.0 on the Cloudflare image and the 0.20 line under `bnd` 0.5.1.
With this branch and `b3nd-save`'s `fix/count-through-bytes-mapper` the first
node closes three more gaps (the wire name, the count, the grammar error) and
reads `gaps 2 open, 6 closed`. With the same `b3nd-save` branch applied by hand
to the Cloudflare image's installed package, that image closes two (the long
prefix and the case of a prefix) and reads `gaps 6 open, 2 closed`.

## Move a prefix between two nodes

```sh
deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix>
```

[`move.js`](./move.js) lists everything under a prefix on one node, reads it,
hands it to another node, reads it back and compares byte for byte. Neither node
knows about the other, and they do not have to be the same software. On
2026-12-18 it moved a prefix from the reference node (`node.rig.ts`, in memory)
to the node written from the document (a SQLite table), 4 of 4 outputs intact.

The command copies and nothing more, because the protocol has no delete: a
sender cannot make a node forget, or check that it has. Asking the source to
stop serving what was copied is an agreement between the caller and that node,
and it differs from node to node. So it is an option of `copyPrefix` in
`move.js`, where the caller says how the retraction is spelled:

```js
await copyPrefix(from, to, prefix, {
  retract: {
    // this source takes an output under another scheme as a retraction
    from: (uri) => [uri.replace(/^mutable:/, "retract:"), toBytes("moved")],
  },
});
```

It then sends one retraction for each output that arrived intact and reads it
back. A miss on that read is all a mover can see; whether the bytes are gone is
the source's word. It retracts nothing if the two nodes turn out to be one
store, and nothing that changed on the source after it was copied. Nothing in
the protocol makes a retraction conditional, so a write landing in the instant
between its last read and the retraction is lost: move a prefix nobody else is
writing to. The demo on b3nd.org moves notes this way in both directions,
between a store in the browser (which takes a null payload, in process) and the
node written from the document (which takes `retract://…`).

## What the second node taught the runner

The second node first stored its outputs in an eventually consistent key-value
store. It passed every check, and the demo's move still found nothing to copy:
the store had been asked to list the prefix while it was empty, and kept
answering "empty" for up to a minute after the writes. The check "a listing sees
a write made after the prefix was listed empty" exists because of that. The node
moved to SQLite.

## Why a second client

`pin.js` is deliberately not the `HttpClient` from this package. Two independent
readings of one document are the cheapest test that the document is complete. If
`pin.js` and `HttpClient` ever disagree about a node, one of them is wrong about
the binding, and that disagreement is the finding.

This is separate from the transport plugs under `src/*/_conformance/`. Those
boot our own server and client together and prove the pair agrees with itself.
The runner here proves a node agrees with the document.
