/// <reference lib="deno.ns" />
/**
 * `mcpJsonOverBytes`: a bytes node, reached by a caller that speaks JSON.
 * The round trip runs through a real bytes store, because the point of the
 * codec is what reaches it and what comes back.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { McpEncodeCtx, McpTextContent } from "../../mcp/codec.ts";
import { mcpJsonOverBytes } from "./json-over-bytes.ts";
import { mcpTextJsonStringify } from "./text-json-stringify.ts";

const ctx: McpEncodeCtx = { signal: new AbortController().signal };
const enc = new TextEncoder();
const text = (content: unknown) =>
  JSON.parse((content as McpTextContent[])[0].text);

Deno.test("json-over-bytes: a JSON payload is decoded to its JSON bytes", () => {
  const codec = mcpJsonOverBytes();
  const [[uri, payload]] = codec.decodeReceiveArgs({
    messages: [["mutable://open/n/1", { text: "hi" }]],
  });
  assertEquals(uri, "mutable://open/n/1");
  assert(payload instanceof Uint8Array);
  assertEquals(new TextDecoder().decode(payload), '{"text":"hi"}');
});

Deno.test("json-over-bytes: a $bytes tag is decoded to those bytes, null stays null", () => {
  const codec = mcpJsonOverBytes();
  const outs = codec.decodeReceiveArgs({
    messages: [
      ["mutable://open/n/raw", { $bytes: "AAH/" }],
      ["mutable://open/n/gone", null],
    ],
  });
  assertEquals(outs[0][1], new Uint8Array([0, 1, 255]));
  assertEquals(outs[1][1], null);
});

Deno.test("json-over-bytes: stored JSON bytes are read back as JSON", async () => {
  const codec = mcpJsonOverBytes();
  const outputs: Output[] = [
    ["mutable://open/n/1", enc.encode('{"text":"hi"}')],
    ["mutable://open/n/raw", new Uint8Array([0, 1, 255])],
    ["mutable://open/n/none", null],
    ["mutable://open/n?fn=ls&format=uris", ["mutable://open/n/1"]],
    ["mutable://open/n?fn=ls", [["mutable://open/n/1", enc.encode("7")]]],
  ];
  assertEquals(text(await codec.encodeRead(outputs, ctx)), [
    { uri: "mutable://open/n/1", payload: { text: "hi" } },
    { uri: "mutable://open/n/raw", payload: { $bytes: "AAH/" } },
    { uri: "mutable://open/n/none", payload: null },
    {
      uri: "mutable://open/n?fn=ls&format=uris",
      payload: ["mutable://open/n/1"],
    },
    { uri: "mutable://open/n?fn=ls", payload: [["mutable://open/n/1", 7]] },
  ]);
});

Deno.test("json-over-bytes: the default codec shows why this one exists", async () => {
  const outputs: Output[] = [["mutable://open/n/1", enc.encode('{"a":1}')]];
  const lossy = text(await mcpTextJsonStringify().encodeRead(outputs, ctx));
  assertEquals(lossy[0].payload["0"], 123); // one key per byte
  const readable = text(await mcpJsonOverBytes().encodeRead(outputs, ctx));
  assertEquals(readable[0].payload, { a: 1 });
});

Deno.test("json-over-bytes: a client revives $bytes and leaves JSON alone", async () => {
  const codec = mcpJsonOverBytes();
  const content = await codec.encodeRead([
    ["mutable://open/n/raw", new Uint8Array([0, 1, 255])],
    ["mutable://open/n/1", enc.encode('{"text":"hi"}')],
  ], ctx);
  const back = codec.decodeReadResponse(content);
  assertEquals(back[0][1], new Uint8Array([0, 1, 255]));
  assertEquals(back[1][1], { text: "hi" });
});

Deno.test("json-over-bytes: a resource read is readable too", async () => {
  const codec = mcpJsonOverBytes();
  const [item] = await codec.encodeReadResource(
    ["mutable://open/n/1", enc.encode('{"text":"hi"}')],
    "b3nd://mutable://open/n/1",
    ctx,
  );
  assertEquals(JSON.parse(item.resource.text ?? "null"), { text: "hi" });
});

Deno.test("json-over-bytes: a message without a payload is refused, never read as null", () => {
  const codec = mcpJsonOverBytes();
  for (const messages of [[["mutable://open/n/1"]], [[]], [["", 1]], ["x"]]) {
    assertThrows(() => codec.decodeReceiveArgs({ messages }), TypeError);
  }
});
