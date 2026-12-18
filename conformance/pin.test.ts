/// <reference lib="deno.ns" />
/** `matches` and `serves` in pin.js: the pattern rules the documents state. */

import { assertEquals } from "@std/assert";
import { matches, serves } from "./pin.js";

Deno.test("pin: pattern matching, segment by segment", () => {
  const cases: [string, string, boolean][] = [
    ["**", "mutable://open/a", true],
    ["mutable://open/app/**", "mutable://open/app/x", true],
    ["mutable://open/app/**", "mutable://open/app/x/y/z", true],
    ["mutable://open/app/**", "mutable://open/app", false], // one or more
    ["mutable://open/app/**", "mutable://open/app2/x", false],
    ["mutable://open/app/*", "mutable://open/app/x", true],
    ["mutable://open/app/*", "mutable://open/app/x/y", false],
    ["mutable://open/app/no*", "mutable://open/app/notes", false], // no partial segments
    ["mutable://open/app/x", "mutable://open/app/x", true],
    ["mutable://open/app/**", "mutable://open/app/x?fn=ls", true], // the query is not matched
    // A wildcard never stands for an empty segment.
    ["mutable://open/app/*", "mutable://open/app/", false],
    ["mutable://open/app/**", "mutable://open/app/", false],
    ["mutable://open/app/**", "mutable://open/app//x", false],
    ["mutable://open/app/**", "mutable://open/app/?fn=ls", false],
    ["mutable://open/*/x", "mutable://open//x", false],
    ["mutable://open/app/a/**/b", "mutable://open/app/a/x/b", false], // ** only at the end
  ];
  for (const [pattern, uri, expected] of cases) {
    assertEquals(matches(pattern, uri), expected, `${pattern} vs ${uri}`);
  }
});

Deno.test("pin: serves reads a status().resources list", () => {
  const receive = ["mutable://open/b3nd-demo/**", "mutable://open/other/**"];
  assertEquals(serves(receive, "mutable://open/b3nd-demo/me/notes/1"), true);
  assertEquals(serves(receive, "mutable://elsewhere/x"), false);
  assertEquals(serves(undefined, "mutable://open/b3nd-demo/x"), false);
});
