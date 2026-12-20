/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import {
  acceptsNestedListsIn,
  nestedListsMediaType,
  tagPayload,
  untagPayload,
} from "./nested-lists.ts";

Deno.test("acceptsNestedListsIn: matches the asked media type only", () => {
  const json = "application/json";
  const yes = [
    "application/json; outputs-frame=2",
    'Application/JSON;Outputs-Frame="3"',
    "application/proto; outputs-frame=2, application/json; outputs-frame=2",
    "text/plain, application/json; outputs-frame=2; q=0.5",
  ];
  const no = [
    undefined,
    null,
    "",
    "*/*",
    "application/json",
    "application/json; outputs-frame=1",
    "application/json; outputs-frame=2; q=0",
    "application/proto; outputs-frame=2",
    "application/x-ndjson; outputs-frame=2",
  ];
  for (const accept of yes) {
    assertEquals(acceptsNestedListsIn(accept, json), true);
  }
  for (const accept of no) {
    assertEquals(acceptsNestedListsIn(accept, json), false);
  }
  assertEquals(
    nestedListsMediaType("application/x-ndjson"),
    "application/x-ndjson; outputs-frame=2",
  );
});

const rows: Output[] = [
  ["x://a/1", new Uint8Array([1, 2, 3])],
  ["x://a/empty", new Uint8Array(0)],
  ["x://a/json", { deep: new Uint8Array([9]) }],
  ["x://a/?cursor", { next: null }],
];

Deno.test("tagPayload: a list with bytes becomes $rows only when nesting", () => {
  assertEquals(tagPayload(rows, { nestedLists: false }), rows);
  assertEquals(tagPayload(rows, { nestedLists: true }), {
    "$rows": [
      ["x://a/1", { "$bytes": "AQID" }],
      ["x://a/empty", { "$bytes": "" }],
      // Deeper than a row's own payload: untouched, JSON as before.
      ["x://a/json", { deep: new Uint8Array([9]) }],
      ["x://a/?cursor", { next: null }],
    ],
  });
  const noBytes: Output[] = [["x://a/1", { n: 1 }]];
  assertEquals(tagPayload(noBytes, { nestedLists: true }), noBytes);
  assertEquals(
    tagPayload(new Uint8Array([255]), { nestedLists: false }),
    { "$bytes": "/w==" },
  );
});

Deno.test("untagPayload: reverses tagPayload through JSON", () => {
  const wire = JSON.parse(
    JSON.stringify(tagPayload(rows, { nestedLists: true })),
  );
  assertEquals(untagPayload(wire, { nestedLists: true }), [
    ["x://a/1", new Uint8Array([1, 2, 3])],
    ["x://a/empty", new Uint8Array(0)],
    ["x://a/json", { deep: { "0": 9 } }],
    ["x://a/?cursor", { next: null }],
  ]);
});

Deno.test("untagPayload: $rows stays an object unless the reader asked", () => {
  const wire = { "$rows": [["x://a/1", { "$bytes": "AQID" }]] };
  assertEquals(untagPayload(wire, { nestedLists: false }), wire);
  for (
    const odd of [
      { "$rows": "nope" },
      { "$rows": [["", 1]] },
      { "$rows": [["x://a", 1, 2]] },
      { "$rows": [], other: 1 },
    ]
  ) {
    assertEquals(untagPayload(odd, { nestedLists: true }), odd);
  }
  assertEquals(
    untagPayload({ "$bytes": "AQID" }, { nestedLists: false }),
    new Uint8Array([1, 2, 3]),
  );
});
