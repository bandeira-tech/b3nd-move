// deno-lint-ignore-file no-import-prefix
/**
 * A node as an assistant sees it.
 *
 *   bnd node --rig conformance/assistant.rig.ts --mcp
 *
 * `bnd node --mcp` turns a rig into an MCP server with three tools:
 * b3nd_status, b3nd_read and b3nd_receive. This rig is not a store. It is
 * a client of a node that is already running (B3ND_NODE, default
 * http://127.0.0.1:9942), so an assistant reads and writes the same
 * outputs the demo page does.
 *
 * It does one thing at its edge, because assistants speak JSON and the
 * node stores bytes: a JSON value going in is encoded to bytes once, and
 * bytes coming out are decoded back when they hold JSON. Bytes that are
 * not JSON come out as { "$bytes": "<base64>" }.
 *
 * It answers for the node, not for itself: `accepted` is the node's own
 * answer to the write, after the round trip.
 */
import { HttpClient } from "jsr:@bandeira-tech/b3nd-move@^0.21.0/http/client";
import { httpOutputsFrame } from "jsr:@bandeira-tech/b3nd-move@^0.21.0/codecs/http";

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

const toBytes = (value: unknown): Uint8Array =>
  value instanceof Uint8Array ? value : te.encode(JSON.stringify(value));

function fromBytes(payload: unknown): unknown {
  if (!(payload instanceof Uint8Array)) return payload; // a miss, or a listing
  try {
    return JSON.parse(td.decode(payload));
  } catch {
    let bin = "";
    for (const b of payload) bin += String.fromCharCode(b);
    return { $bytes: btoa(bin) };
  }
}

export default (env: Record<string, string>) => {
  const node = new HttpClient({
    url: env.B3ND_NODE ?? "http://127.0.0.1:9942",
    codec: httpOutputsFrame(),
  });
  const receive = (outputs: [string, unknown][]) =>
    node.receive(outputs.map(([uri, payload]) => [uri, toBytes(payload)]));
  return {
    receive,
    send: receive,
    read: async (locators: string[]) =>
      (await node.read(locators)).map((
        [uri, payload],
      ) => [uri, fromBytes(payload)]),
    observe: (locators: string[], signal: AbortSignal) =>
      node.observe(locators, signal),
    status: () => node.status(),
  };
};
