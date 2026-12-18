// deno-lint-ignore-file no-import-prefix
// (inline jsr: specifiers on purpose: this file must load standalone
// through `bnd node --rig <path>`, with no import map beside it.)
/**
 * The smallest standard node: one in-memory bytes store behind the
 * three verbs. Used to exercise the conformance runner locally.
 *
 *   bnd node --rig conformance/node.rig.ts --http=127.0.0.1:9942 --cors '*'
 *
 * Nothing here is specific to the conformance suite. It is the same
 * wiring every b3nd-free image uses, with MemoryStore swapped in.
 */
import { connection, Rig } from "jsr:@bandeira-tech/b3nd-core@^0.26.0/rig";
import { BYTES_ENTITY } from "jsr:@bandeira-tech/b3nd-save@^0.14.0";
import {
  mapToBytes,
  SaveClient,
} from "jsr:@bandeira-tech/b3nd-save@^0.14.0/clients";
import { MemoryStore } from "jsr:@bandeira-tech/b3nd-save@^0.14.0/memory";

export default async () => {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const all = connection(client, ["**"]);
  return new Rig({ routes: { receive: [all], read: [all], observe: [all] } });
};
