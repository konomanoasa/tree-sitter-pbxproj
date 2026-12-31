import assert from "node:assert/strict";
import { test } from "node:test";
import { snapshot } from "./support/cst.js";
import { createParser, parse } from "./support/parser.js";

test("only the leading BOM is skipped and the original byte offsets survive CRLF", () => {
  const tree = parse('\uFEFF\r\n{a="a\uFEFFb";}');
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, []);
  assert.deepEqual(
    tree.nodes
      .filter((n) => n.kind === "string_content")
      .map((n) => [n.start, n.end]),
    [
      [6, 7],
      [9, 14],
    ],
  );
});

for (const { name, prefix, suffix, owner, text, unicode } of [
  {
    name: "a bare string",
    prefix: "{a=ab",
    suffix: "cd;}",
    owner: "string",
    text: "string_content",
    unicode: false,
  },
  {
    name: "a quoted string",
    prefix: '{a="ab',
    suffix: 'cd";}',
    owner: "string",
    text: "string_content",
    unicode: true,
  },
  {
    name: "data",
    prefix: "{a=<ab",
    suffix: "cd>;}",
    owner: "data",
    text: "hex_digits",
    unicode: false,
  },
  {
    name: "a line comment",
    prefix: "//ab",
    suffix: "cd\n{}",
    owner: "line_comment",
    text: "comment_text",
    unicode: true,
  },
  {
    name: "a block comment",
    prefix: "{}/*ab",
    suffix: "cd*/",
    owner: "block_comment",
    text: "comment_text",
    unicode: true,
  },
  {
    name: "the ignored rest of a document",
    prefix: "a;)b",
    suffix: "cd",
    owner: "ignored_suffix",
    text: "ignored_text",
    unicode: true,
  },
]) {
  test(`NUL, BOM, U+FFFD and decoding failures keep distinct ranges inside ${name}`, () => {
    for (const bytes of [
      Buffer.from([0]),
      Buffer.from("\uFFFD"),
      Buffer.from("\uFEFF"),
      Buffer.from([255, 254]),
    ]) {
      const start = Buffer.byteLength(prefix);
      const end = start + bytes.length;
      const source = Buffer.concat([
        Buffer.from(prefix),
        bytes,
        Buffer.from(suffix),
      ]);
      const tree = parse(source);
      const invalidEncoding = bytes[0] === 255;
      const reason = invalidEncoding ? "invalid_encoding" : "invalid_character";
      const retained = unicode && !invalidEncoding;
      assert.equal(tree.hasError, false, tree.cst);
      assert.deepEqual(
        tree.issues,
        retained ? [] : [[owner, "invalid_syntax", reason, start, end]],
        tree.cst,
      );
      assert.deepEqual(
        tree.nodes
          .filter((n) => n.kind === text && n.start >= start - 2)
          .map((n) => [n.start, n.end]),
        retained
          ? [[start - 2, end + 2]]
          : [
              [start - 2, start],
              [end, end + 2],
            ],
        tree.cst,
      );
    }
  });
}

for (const [prefix, owner] of [
  ['{a="\\', "string"],
  ['{a="\\U', "unicode_escape"],
]) {
  test(`decoding failures after ${prefix} do not also report a missing escape part`, () => {
    const source = Buffer.concat([
      Buffer.from(prefix),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('z";}'),
    ]);
    const tree = parse(source);
    const start = Buffer.byteLength(prefix);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(tree.issues, [
      [owner, "invalid_syntax", "invalid_encoding", start, start + 2],
    ]);
  });
}

test("invalid characters and decoding failures alone leave the document without a value", () => {
  const tree = parse(Buffer.from([0x23, 0x20, 0xff]));
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, [
    ["property_list", "invalid_syntax", "invalid_character", 0, 1],
    ["property_list", "invalid_syntax", "invalid_encoding", 2, 3],
    ["property_list", "incomplete_syntax", "missing_value", 3, 3],
  ]);
  const parser = createParser();
  for (const source of ["\uD800", "\uDC00"]) {
    assert.deepEqual(utf16Issues(parser.parse(source).rootNode), [
      ["property_list", "invalid_syntax", "invalid_encoding", 0, 1],
      ["property_list", "incomplete_syntax", "missing_value", 1, 1],
    ]);
  }
});

test("a decoding failure before a bare character belongs to the first key", () => {
  const tree = parse(Buffer.from([0xff, 0x61]));
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, [
    ["string", "invalid_syntax", "invalid_encoding", 0, 1],
    ["entry", "incomplete_syntax", "missing_entry_terminator", 2, 2],
  ]);
});

test("digits next to a decoding failure in data do not also miss a digit", () => {
  const source = Buffer.concat([
    Buffer.from("{a=<1"),
    Buffer.from([0xff]),
    Buffer.from("2 3>;}"),
  ]);
  const tree = parse(source);
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, [
    ["data", "invalid_syntax", "invalid_encoding", 5, 6],
    ["data", "invalid_syntax", "missing_hex_digit", 9, 9],
  ]);
});

function utf16Issues(root) {
  return root.descendantsOfType("syntax_issue").map((issue) => {
    const outcome = issue.firstNamedChild;
    return [
      issue.parent.type,
      outcome.type,
      outcome.firstNamedChild.type,
      issue.startIndex,
      issue.endIndex,
    ];
  });
}

for (const { name, source, expected } of [
  {
    name: "a bare string",
    source: "{a=x\uD800y;}",
    expected: [["string", "invalid_syntax", "invalid_encoding", 4, 5]],
  },
  {
    name: "a quoted string",
    source: '{a="x\uDC00y";}',
    expected: [["string", "invalid_syntax", "invalid_encoding", 5, 6]],
  },
  {
    name: "data",
    source: "{a=<00\uD800>;}",
    expected: [["data", "invalid_syntax", "invalid_encoding", 6, 7]],
  },
  {
    name: "a line comment",
    source: "//x\uDC00\n{}",
    expected: [["line_comment", "invalid_syntax", "invalid_encoding", 3, 4]],
  },
  {
    name: "a block comment",
    source: "{}/*x\uD800*/",
    expected: [["block_comment", "invalid_syntax", "invalid_encoding", 5, 6]],
  },
  {
    name: "an escape",
    source: '{a="\\\uD800";}',
    expected: [["string", "invalid_syntax", "invalid_encoding", 5, 6]],
  },
  {
    name: "a Unicode escape",
    source: '{a="\\U\uDC00";}',
    expected: [["unicode_escape", "invalid_syntax", "invalid_encoding", 6, 7]],
  },
  {
    name: "the ignored rest of a document",
    source: "a;\uD800\uD800b",
    expected: [["ignored_suffix", "invalid_syntax", "invalid_encoding", 2, 4]],
  },
  {
    name: "the gap between entries",
    source: "{a=1; \uDC00\uD800 b=2;}",
    expected: [["dictionary", "invalid_syntax", "invalid_encoding", 6, 8]],
  },
  {
    name: "the gap after a string recovered at a newline",
    source: '{a="b\n; \uDC00}',
    expected: [
      ["string", "incomplete_syntax", "missing_string_close", 5, 5],
      ["dictionary", "invalid_syntax", "invalid_encoding", 8, 9],
    ],
  },
]) {
  test(`UTF-16 lone surrogates in ${name} are decoding failures`, () => {
    const parser = createParser();
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, root.toString());
    assert.deepEqual(utf16Issues(root), expected);
  });
}

test("UTF-16 chunks ending inside a surrogate pair keep the escaped character whole", () => {
  const parser = createParser();
  const source = '{a="\\\u{1F600}";}';
  const expectedTree = snapshot(parser.parse(source).rootNode);
  for (const bufferSize of [2, 3]) {
    const root = parser.parse(source, null, { bufferSize }).rootNode;
    assert.deepEqual(snapshot(root), expectedTree, `bufferSize ${bufferSize}`);
    const [, value] = root.descendantsOfType("string");
    assert.deepEqual(
      value.children.map((node) => [node.type, node.startIndex, node.endIndex]),
      [
        ['"', 3, 4],
        ["escape_sequence", 4, 7],
        ['"', 7, 8],
      ],
      `bufferSize ${bufferSize}`,
    );
  }
});

for (const [prefix, suffix, owner] of [
  ["", " {}", "property_list"],
  ["{} ", "", "property_list"],
  ["{a=1;", " b=2;}", "dictionary"],
  ['{"x" ', "=1;}", "entry"],
  ["{a=", ' "item";}', "entry"],
  ["{a=1 ", ";}", "entry"],
  ["{a=(a ", ",b);}", "array"],
  ["{a=(a,", " b);}", "array"],
]) {
  test(`isolated invalid bytes in ${prefix}…${suffix} stay on the ${owner}`, () => {
    const source = Buffer.concat([
      Buffer.from(prefix),
      Buffer.from([0xff, 0xfe, 0, 0x23]),
      Buffer.from(suffix),
    ]);
    const tree = parse(source);
    const start = Buffer.byteLength(prefix);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(
      tree.issues,
      [
        [owner, "invalid_syntax", "invalid_encoding", start, start + 2],
        [owner, "invalid_syntax", "invalid_character", start + 2, start + 4],
      ],
      tree.cst,
    );
  });
}
