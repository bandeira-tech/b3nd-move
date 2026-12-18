# Building an app on a node

**Status:** a recipe, 2026-12-18. It is what five independent builds converged
on: the demo written for b3nd.org and four apps written by coding agents that
were given only [`http-binding.md`](./http-binding.md), the protocol document
and [`conformance/pin.js`](../conformance/pin.js).

An app built this way has no backend of its own. It is a page, plus a node
address the person can change.

## The recipe

1. **Ask the node what it serves.** Read `status()` once at start. Match the URI
   prefix you plan to use against `resources.receive` and `resources.read` as
   patterns, and stop with a clear message if it is not covered. If you have no
   prefix yet, take one inside the first pattern the node accepts, as the sample
   below does. Whether `resources.observe` lists anything decides step 5.
2. **Give each space its own prefix.** Generate a short random id once and put
   everything under `<something the node accepts>/<id>/`. Keep the id in the
   browser for a space one person uses; put it in the page's address for one
   that people share. On a node that takes anyone's writes this is what keeps
   two spaces apart. It is not access control: anyone who knows the prefix can
   read and write it.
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
import { fromBytes, httpPin, serves, toBytes } from "./pin.js";

const node = httpPin("http://127.0.0.1:9942");

// 1. ask the node what it serves, and pick a place it accepts
const status = await node.status();
const { receive = [], read = [], observe = [] } = status.resources ?? {};
const root = receive.includes("**")
  ? "mutable://open/my-app" // the node takes anything: choose your own
  : receive[0].replace(/\/\*\*$/, "/my-app"); // inside the first place it takes
// 2. one short random id per space, kept in the page's address so it can be shared
if (!location.hash) location.hash = crypto.randomUUID().slice(0, 12);
const mySpaceId = location.hash.slice(1);
const prefix = `${root}/${mySpaceId}`;
// a pattern covers uris, so ask about a uri under the prefix, not the prefix
if (!serves(receive, `${prefix}/x`) || !serves(read, `${prefix}/x`)) {
  throw new Error(`This node does not serve ${prefix}`);
}

// 3. one output per item, named so that sorting gives the order
const name = `${String(Date.now()).padStart(15, "0")}-${
  crypto.randomUUID().slice(0, 8)
}`;
const [answer] = await node.receive([[
  `${prefix}/${name}`,
  toBytes({ text: "hi" }),
]]);
if (!answer.accepted) throw new Error(answer.error);

// 4. load in two steps, a few dozen per call, and survive a stray output
const [[, uris]] = await node.read([`${prefix}/?fn=ls&format=uris`]);
const notes = [];
for (let i = 0; i < uris.length; i += 32) {
  for (const [uri, payload] of await node.read(uris.sort().slice(i, i + 32))) {
    if (payload === null) continue; // gone since it was listed
    try {
      notes.push({ uri, value: fromBytes(payload) });
    } catch {
      // not JSON: someone else wrote here; skip it
    }
  }
}

// 5. stay current, if the node offers it
if (serves(observe, `${prefix}/x`)) {
  const stop = new AbortController();
  for await (const changed of node.observe([`${prefix}/*`], stop.signal)) {
    // re-read `changed`
  }
}
```

`pin.js` is an ES module with no dependencies. Copy it beside your page, and
serve the page over http: a module cannot be imported from a page opened as a
file.

## Things the recipe does not decide for you

- **Changing an item** is a second `receive` to the same URI: the new value
  replaces the old one. There is no compare-and-swap, so when two people change
  one item at once the last write wins. Keep what changes together in one output
  and what changes separately in separate outputs.
- **Sharing** is sharing the prefix. Put the random id where it can be passed
  on, for example in the page's address, and whoever opens that address sees the
  same outputs.
- **Limits and expiry.** A node may cap payload size, batch size and how long it
  keeps an output. There is no standard place for these yet; look in
  `status().details`, and expect a refusal or a `400` when one is exceeded. On a
  node that expires outputs, "survives closing the browser" lasts that long.
- **Order across devices** comes from each device's clock when names start with
  a timestamp. Two devices with different clocks interleave oddly; nothing here
  gives a shared order. How often to poll a node without `observe` is yours to
  choose; a few seconds is typical.
- **Short prefixes.** On the Cloudflare image a listing fails once its prefix
  reaches about 50 bytes (binding document, section 9, gap 12), so keep the part
  before your items short.

## Handing this to a coding agent

Give it the two documents and `pin.js`, and say what you want. This is the
instruction the agent builds started from, in short:

> Build a small shared notes app as a single web page. It must have no backend
> of its own: it stores and reads its notes through a b3nd node at
> `<node address>`. Work only from `protocol.md`, `http-binding.md` and
> `pin.js`, which you may copy into the project. Find out from the node itself
> which prefixes it accepts. Verify it works by adding two notes through the
> app's own code and reading them back with a fresh client.

Four runs each reached a working app in seven to nine tool calls. The last two
were also given this recipe, and built a shared checklist and a guestbook.

## What an app built this way does not have yet

- **Privacy.** A node that accepts anyone's writes lets anyone read them.
  Signing, encryption and access rules live above this layer, in `b3nd-canon`,
  and are not covered by this recipe.
- **A delete.** There is none in the protocol, on purpose: a sender cannot make
  a node forget, or check that it has. If your app needs items to go away, agree
  with the node on an output that means "stop serving this" and send it with
  `receive` (binding document, section 4), or write a value your own app reads
  as removed. On a node you do not run, ask its operator what it takes.
- **History.** An observer that was away does not learn what it missed.
- **Durability you can ask about.** A node does not say how long it keeps
  outputs or whether they survive a restart, except in its own free-form
  `details`.
