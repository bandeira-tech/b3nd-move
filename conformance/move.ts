/**
 * Copy everything under a URI prefix from one node to another, over the
 * HTTP binding, and verify each output on arrival.
 *
 *   deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix>
 *
 * Exits 1 if any output did not arrive intact.
 */
import { httpPin } from "./pin.js";
import { copyPrefix } from "./move.js";

const [fromUrl, toUrl, prefix] = Deno.args;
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
      `${row.ok ? "MOVED " : "FAILED"} ${row.uri}  ${row.bytes} bytes` +
        (row.error ? `  — ${row.error}` : ""),
    ),
});
console.log(
  `\n${report.moved}/${report.total} outputs under ${report.prefix} are now on ${toUrl}` +
    (report.failed ? `; ${report.failed} failed` : "") +
    `\nThe source still holds its copy: this binding cannot send a delete.`,
);
Deno.exit(report.failed > 0 || report.total === 0 ? 1 : 0);
