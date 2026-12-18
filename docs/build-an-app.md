# Building an app on a node

**Status:** a recipe, 2026-12-18. It is what three independent builds converged
on: the demo on b3nd.org and two apps written by coding agents that were given
only [`http-binding.md`](./http-binding.md), the protocol document and
[`conformance/pin.js`](../conformance/pin.js).

An app built this way has no backend of its own. It is a page, plus a node
address the person can change.

## The recipe

1. **Ask the node what it serves.** Read `status()` once at start. Match the URI
   prefix you plan to use against `resources.receive` and `resources.read` as
   patterns, and stop with a clear message if it is not covered. Whether
   `resources.observe` lists anything decides step 5.
2. **Give each person their own prefix.** Generate a random id once, keep it in
   the browser, and put everything under `<something the node accepts>/<id>/`.
   On a node that takes anyone's writes this is what keeps two people apart. It
   is not access control: anyone who knows the prefix can read and write it.
3. **Store one output per item.** Encode each item to bytes once (JSON is fine)
   and write it at `<prefix>/<name>`. Name items so that sorting gives the order
   you want, for example a zero-padded timestamp and a random suffix. Do not
   keep the whole list in one output: two tabs adding at once lose a write.
4. **Load in two steps.** Read `<prefix>/?fn=ls&format=uris` (with the trailing
   slash), then read the URIs it returns, a few dozen per call. Never rely on a
   full-format listing over HTTP.
5. **Stay current.** If the node serves `observe`, subscribe to `<prefix>/*` and
   re-read the URIs each frame names. Keep one subscription per browser, not one
   per tab: a browser allows about six connections to a host. If the node does
   not serve `observe`, read again after your own writes and poll.
6. **Read back what matters.** `accepted: true` is the node's word that it took
   the output. When losing it would hurt, read the URI back.
7. **Let the person leave.** Moving is: list everything under the prefix, read
   it, hand it to another node, read it back and compare, then ask the old node
   to remove it. [`conformance/move.js`](../conformance/move.js) is that, in
   about a hundred lines.

## With `pin.js`

```js
import { fromBytes, httpPin, toBytes } from "./pin.js";

const node = httpPin("http://127.0.0.1:9942");
const prefix = "mutable://open/my-app/" + mySpaceId;

// write
const uri = `${prefix}/notes/${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const [answer] = await node.receive([[uri, toBytes({ text: "hi" })]]);
if (!answer.accepted) throw new Error(answer.error);

// load
const [[, uris]] = await node.read([`${prefix}/notes/?fn=ls&format=uris`]);
const notes = (await node.read(uris.sort()))
  .map(([uri, payload]) => ({ uri, ...fromBytes(payload) }));

// stay current
const stop = new AbortController();
for await (const changed of node.observe([`${prefix}/notes/*`], stop.signal)) {
  // re-read `changed`
}
```

`pin.js` is an ES module with no dependencies. Copy it beside your page.

## Handing this to a coding agent

Give it the two documents and `pin.js`, and say what you want. This is the
instruction both agent builds started from, in short:

> Build a small shared notes app as a single web page. It must have no backend
> of its own: it stores and reads its notes through a b3nd node at
> `<node address>`. Work only from `protocol.md`, `http-binding.md` and
> `pin.js`, which you may copy into the project. Find out from the node itself
> which prefixes it accepts. Verify it works by adding two notes through the
> app's own code and reading them back with a fresh client.

Both runs reached a working app in eight tool calls.

## What an app built this way does not have yet

- **Privacy.** A node that accepts anyone's writes lets anyone read them.
  Signing, encryption and access rules live above this layer, in `b3nd-canon`,
  and are not covered by this recipe.
- **A guaranteed delete.** A node on the released packages cannot be sent one
  over HTTP (binding document, section 9, gap 2).
- **History.** An observer that was away does not learn what it missed.
