/**
 * Copy everything under a URI prefix from one node to another, over the
 * HTTP binding, and verify each output on arrival.
 *
 *   deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix>
 *
 * It copies and nothing more. Asking the source to stop serving what was
 * copied is an agreement between the caller and that node, so it is an
 * option of `copyPrefix` in `move.js` (`retract`), not of this command.
 *
 * Exits 1 if any output did not arrive intact.
 */
import { httpPin } from "./pin.js";
import { copyPrefix } from "./move.js";

const [fromUrl, toUrl, prefix] = Deno.args.filter((a) => !a.startsWith("--"));
if (!fromUrl || !toUrl || !prefix) {
  console.error(
    "usage: deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix>",
  );
  Deno.exit(2);
}

const report = await copyPrefix(httpPin(fromUrl), httpPin(toUrl), prefix, {
  onProgress: (
    row: { ok: boolean; uri: string; bytes: number; error?: string },
  ) =>
    console.log(
      `${row.ok ? "COPIED" : "FAILED"} ${row.uri}  ${row.bytes} bytes` +
        (row.error ? `  — ${row.error}` : ""),
    ),
});
console.log(
  `\n${report.moved}/${report.total} outputs under ${report.prefix} are now on ${toUrl}` +
    (report.failed ? `; ${report.failed} failed` : "") +
    `\nThe source still serves its copy. There is no delete in the protocol:` +
    `\nasking ${fromUrl} to stop serving it is an agreement between you and that node.`,
);
Deno.exit(report.failed > 0 || report.total === 0 ? 1 : 0);
