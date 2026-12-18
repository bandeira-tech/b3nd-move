/// <reference lib="deno.ns" />
/**
 * `GET /api/v1/status` through `httpApi`: the node names the binding and
 * the codec it speaks, so a caller can learn them from the node.
 */

import { assertEquals } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { httpNdjson, httpOutputsFrame } from "../codecs/http/mod.ts";
import type { HttpBatchCodec } from "./codec.ts";
import { HTTP_BINDING, httpApi } from "./service.ts";

class StubNode implements ProtocolInterfaceNode {
  receive(outs: Output[]): Promise<ReceiveResult[]> {
    return Promise.resolve(outs.map(() => ({ accepted: true })));
  }
  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    return Promise.resolve(urls.map((u): Output<T> => [u, null as T]));
  }
  // deno-lint-ignore require-yield
  async *observe(): AsyncIterable<readonly string[]> {
    return;
  }
  status(): Promise<StatusResult> {
    return Promise.resolve({ status: "healthy", fns: ["read"] });
  }
}

const status = async (api: (req: Request) => Promise<Response>) =>
  await (await api(new Request("http://node.test/api/v1/status"))).json();

Deno.test("status: names the binding and the outputs-frame codec", async () => {
  const body = await status(
    httpApi(new StubNode(), { codec: httpOutputsFrame() }),
  );
  assertEquals(body.wire, { binding: HTTP_BINDING, codec: "outputs-frame" });
  assertEquals(body.status, "healthy");
  assertEquals(body.fns, ["read"]);
});

Deno.test("status: names the ndjson codec", async () => {
  const body = await status(httpApi(new StubNode(), { codec: httpNdjson() }));
  assertEquals(body.wire, { binding: HTTP_BINDING, codec: "ndjson" });
});

Deno.test("status: an unnamed custom codec advertises the binding only", async () => {
  const { name: _name, ...unnamed } = httpOutputsFrame();
  const body = await status(
    httpApi(new StubNode(), { codec: unnamed as HttpBatchCodec }),
  );
  assertEquals(body.wire, { binding: HTTP_BINDING });
});

Deno.test("status: operator statusMeta wins over the default wire", async () => {
  const body = await status(
    httpApi(new StubNode(), {
      codec: httpOutputsFrame(),
      statusMeta: { wire: { binding: "custom/1" }, region: "eu" },
    }),
  );
  assertEquals(body.wire, { binding: "custom/1" });
  assertEquals(body.region, "eu");
});
