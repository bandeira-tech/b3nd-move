/**
 * Copy everything under a URI prefix from one node to another, over the
 * HTTP binding, and verify each output on arrival.
 *
 *   deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix> [--delete-source]
 *
 * Exits 1 if any output did not arrive intact.
 */
import { httpPin } from "./pin.js";
import { copyPrefix } from "./move.js";

const deleteSource = Deno.args.includes("--delete-source");
const [fromUrl, toUrl, prefix] = Deno.args.filter((a) => !a.startsWith("--"));
if (!fromUrl || !toUrl || !prefix) {
  console.error(
    "usage: deno run --allow-net conformance/move.ts <from-url> <to-url> <prefix>",
  );
  Deno.exit(2);
}

const sameAddress = (a: string, b: string) =>
  new URL(a).href.replace(/\/+$/, "") === new URL(b).href.replace(/\/+$/, "");
if (deleteSource && sameAddress(fromUrl, toUrl)) {
  console.error(
    "refusing --delete-source: the source and the destination are the same address",
  );
  Deno.exit(2);
}

const report = await copyPrefix(httpPin(fromUrl), httpPin(toUrl), prefix, {
  deleteSource,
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
    (deleteSource
      ? report.deleteRefused
        ? `\nNothing was removed from ${fromUrl}: ${report.deleteRefused}`
        : `\n${report.removed}/${report.moved} were then removed from ${fromUrl}` +
          (report.removed < report.moved
            ? "; the rest stay there (changed since the copy, or the source refused)"
            : "")
      : `\nThe source still holds its copy. Pass --delete-source to remove it.`) +
    (deleteSource && report.remaining
      ? `\n${report.remaining} outputs are still listed under the prefix on the source.`
      : "") +
    (report.markLeft
      ? `\nThe destination would not remove the check mark: ${report.markLeft}`
      : ""),
);
Deno.exit(report.failed > 0 || report.total === 0 ? 1 : 0);
