import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "./support/parser.js";

test("vertical tabs and form feeds are layout outside data and invalid inside", () => {
  const tree = parse("\v\f{a=<00\v\f11>;}");
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, [
    ["data", "invalid_syntax", "invalid_character", 8, 10],
  ]);
});

for (const separator of ["\r", "\n", "\u2028", "\u2029"]) {
  test(`${JSON.stringify(separator)} ends a line comment and separates data bytes`, () => {
    const tree = parse(`//head${separator}{a=<ab${separator}cd>;}`);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(tree.issues, []);
    assert.deepEqual(
      tree.nodes
        .filter((n) => n.kind === "comment_text" || n.kind === "hex_digits")
        .map((n) => n.end - n.start),
      [4, 2, 2],
    );
  });
}
