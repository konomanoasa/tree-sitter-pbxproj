import assert from "node:assert/strict";
import { test } from "node:test";
import { snapshot } from "./support/cst.js";
import { applyEdits, createParser, parse } from "./support/parser.js";

function assertIncrementalEqualsFresh(initial, edits, source) {
  try {
    assert.deepEqual(
      applyEdits(initial, edits),
      Buffer.from(source),
      "edited input differs",
    );
    const fresh = parse(source);
    const incremental = parse(initial, edits);
    assert.equal(incremental.hasError, fresh.hasError, incremental.cst);
    assert.deepEqual(incremental.nodes, fresh.nodes);
    return incremental;
  } catch (error) {
    if (error instanceof Error)
      error.message += `\n${JSON.stringify({ initial, edits, source })}`;
    throw error;
  }
}

function point(source, index) {
  const lines = source.slice(0, index).split("\n");
  return { row: lines.length - 1, column: lines.at(-1).length };
}

function checkHistory(initial, edits) {
  const parser = createParser();
  let source = initial;
  let tree = parser.parse(source);
  for (const { startIndex, deleteCount = 0, insert = "" } of edits) {
    const oldEndIndex = startIndex + deleteCount;
    const newEndIndex = startIndex + insert.length;
    assert.ok(startIndex >= 0 && oldEndIndex <= source.length);
    const next =
      source.slice(0, startIndex) + insert + source.slice(oldEndIndex);
    tree.edit({
      startIndex,
      oldEndIndex,
      newEndIndex,
      startPosition: point(source, startIndex),
      oldEndPosition: point(source, oldEndIndex),
      newEndPosition: point(next, newEndIndex),
    });
    tree = parser.parse(next, tree);
    const fresh = parser.parse(next);
    assert.equal(fresh.rootNode.hasError, false, JSON.stringify(next));
    assert.deepEqual(
      snapshot(tree.rootNode),
      snapshot(fresh.rootNode),
      JSON.stringify({ source, next }),
    );
    source = next;
  }
  return tree.rootNode;
}

test("a missing value changes outcome when its terminator disappears and returns", () => {
  checkHistory("{a=1;b=2;}", [
    { startIndex: 3, deleteCount: 1 },
    { startIndex: 3, deleteCount: 6 },
    { startIndex: 3, insert: ";b=2;}" },
    { startIndex: 3, insert: "1" },
  ]);
});

test("an invalid character after an opening parenthesis follows a distant comma", () => {
  checkHistory('=(;(#\n\n///*c*///;\n,\n}#*c*//*c*/\nx"(##"x""(', [
    { startIndex: 14, deleteCount: 3 },
    { startIndex: 29, deleteCount: 1 },
    { startIndex: 30, insert: "}" },
    { startIndex: 7, deleteCount: 1, insert: "(" },
  ]);
});

for (const newline of ["\r", "\n", "\r\n"]) {
  test(`inserting equals after ${JSON.stringify(newline)} turns an unterminated value into the next key`, () => {
    const initial = `{a="b${newline}2;}`;
    const root = checkHistory(initial, [
      { startIndex: initial.indexOf("2"), insert: "=" },
    ]);
    const [first, second] = root.descendantsOfType("entry");
    assert.equal(first.childForFieldName("value"), null);
    assert.equal(second.childForFieldName("key")?.text, '"b');
    assert.equal(second.childForFieldName("value")?.text, "2");
  });
}

for (const { name, open, suffix, before, after = [] } of [
  {
    name: "closing a multiline string at EOF reverses key recovery across a comment",
    open: "{a='b\n/* note */=2;}",
    suffix: "';}",
    before: [
      ["entry", "incomplete_syntax", "missing_value", 3, 3],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 3, 3],
      ["string", "incomplete_syntax", "missing_string_close", 5, 5],
    ],
  },
  {
    name: "closing a multiline string at EOF moves an isolated invalid character out of the value position",
    open: '{a=# > "b\n=2;}',
    suffix: '";}',
    before: [
      ["string", "invalid_syntax", "invalid_character", 3, 4],
      ["entry", "invalid_syntax", "invalid_character", 5, 6],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 7, 7],
      ["string", "incomplete_syntax", "missing_string_close", 9, 9],
    ],
    after: [
      ["entry", "invalid_syntax", "invalid_character", 3, 4],
      ["entry", "invalid_syntax", "invalid_character", 5, 6],
    ],
  },
  {
    name: "closing a multiline string at EOF changes the required separator after a key but leaves it missing",
    open: '{a "b\n=2;}',
    suffix: '";}',
    before: [
      ["entry", "invalid_syntax", "missing_entry_terminator", 3, 3],
      ["string", "incomplete_syntax", "missing_string_close", 5, 5],
    ],
    after: [["entry", "invalid_syntax", "missing_key_separator", 3, 3]],
  },
  {
    name: "closing a multiline string at EOF absorbs incomplete entries, nested containers and data",
    open: '{a="b\n; c=; =x; d y; e=(z q; f=<0; g=({h=1,2);}',
    suffix: '";}',
    before: [
      ["string", "incomplete_syntax", "missing_string_close", 5, 5],
      ["entry", "incomplete_syntax", "missing_value", 10, 10],
      ["entry", "incomplete_syntax", "missing_key", 12, 12],
      ["entry", "incomplete_syntax", "missing_key_separator", 18, 18],
      ["array", "incomplete_syntax", "missing_value_separator", 26, 26],
      ["array", "incomplete_syntax", "missing_array_close", 27, 27],
      ["data", "incomplete_syntax", "missing_hex_digit", 33, 33],
      ["data", "incomplete_syntax", "missing_data_close", 33, 33],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 42, 42],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 42, 42],
    ],
  },
  {
    name: "closing a multiline string at EOF absorbs invalid characters, keys, separators and values",
    open: '{a="b\n;#,(c)=1;;d==<g0>;}e',
    suffix: '";}',
    before: [
      ["string", "incomplete_syntax", "missing_string_close", 5, 5],
      ["dictionary", "incomplete_syntax", "invalid_character", 7, 8],
      ["dictionary", "incomplete_syntax", "invalid_character", 8, 9],
      ["entry", "incomplete_syntax", "invalid_key", 9, 12],
      ["dictionary", "incomplete_syntax", "unexpected_separator", 15, 16],
      ["entry", "incomplete_syntax", "unexpected_separator", 18, 19],
      ["data", "incomplete_syntax", "invalid_character", 20, 21],
      ["data", "incomplete_syntax", "missing_hex_digit", 22, 22],
      ["property_list", "incomplete_syntax", "unexpected_value", 25, 26],
    ],
  },
  {
    name: "closing a multiline string at EOF preserves the invalid key around it",
    open: '{(c,"x\nd)=#;}',
    suffix: '")=1;}',
    before: [
      ["entry", "invalid_syntax", "invalid_key", 1, 9],
      ["string", "incomplete_syntax", "missing_string_close", 6, 6],
      ["array", "incomplete_syntax", "missing_value_separator", 7, 7],
      ["string", "incomplete_syntax", "invalid_character", 10, 11],
    ],
    after: [["entry", "invalid_syntax", "invalid_key", 1, 15]],
  },
  {
    name: "closing a multiline string at EOF preserves an earlier missing semicolon and missing escape digits",
    open: "{a=x \"b\n; c='\\U';}",
    suffix: '";}',
    before: [
      ["entry", "invalid_syntax", "missing_entry_terminator", 5, 5],
      ["string", "incomplete_syntax", "missing_string_close", 7, 7],
      ["unicode_escape", "invalid_syntax", "missing_unicode_digits", 15, 15],
    ],
    after: [
      ["entry", "invalid_syntax", "missing_entry_terminator", 5, 5],
      ["unicode_escape", "invalid_syntax", "missing_unicode_digits", 15, 15],
    ],
  },
  {
    name: "closing a quote at EOF turns the ignored rest of a document into an entry",
    open: '# a;\n"b\n} ',
    suffix: '"=2',
    before: [["property_list", "invalid_syntax", "invalid_character", 0, 1]],
    after: [
      ["property_list", "invalid_syntax", "invalid_character", 0, 1],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 13, 13],
    ],
  },
  {
    name: "a word at EOF only moves an invalid character behind the missing terminator",
    open: "a=1 #",
    suffix: "x",
    before: [
      ["entry", "invalid_syntax", "invalid_character", 4, 5],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 5, 5],
    ],
    after: [["entry", "invalid_syntax", "missing_entry_terminator", 4, 4]],
  },
  {
    name: "a second slash at EOF turns a lone key into a comment",
    open: "/",
    suffix: "/",
    before: [["entry", "incomplete_syntax", "missing_entry_terminator", 1, 1]],
  },
  {
    name: "a second slash at EOF turns an extra value into a comment",
    open: "{}/",
    suffix: "/",
    before: [["property_list", "incomplete_syntax", "unexpected_value", 2, 3]],
  },
  {
    name: "a second slash at EOF leaves room for the terminator missing before it",
    open: "{a=1 /",
    suffix: "/\n;}",
    before: [
      ["entry", "incomplete_syntax", "missing_entry_terminator", 5, 5],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 6, 6],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 6, 6],
    ],
  },
  {
    name: "a second slash at EOF leaves room for the equals sign missing before it",
    open: "{a /",
    suffix: "/\n=1;}",
    before: [
      ["entry", "incomplete_syntax", "missing_key_separator", 3, 3],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 4, 4],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 4, 4],
    ],
  },
  {
    name: "a second slash at EOF leaves room for the comma missing before it",
    open: "{a=(b /",
    suffix: "/\n,);}",
    before: [
      ["array", "incomplete_syntax", "missing_value_separator", 6, 6],
      ["array", "incomplete_syntax", "missing_array_close", 7, 7],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 7, 7],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 7, 7],
    ],
  },
  {
    name: "a second slash at EOF starts a comment after discarded data",
    open: "{a=(b,<0 /",
    suffix: "/\n);}",
    before: [
      ["data", "incomplete_syntax", "missing_hex_digit", 8, 8],
      ["data", "incomplete_syntax", "invalid_character", 9, 10],
      ["data", "incomplete_syntax", "missing_data_close", 10, 10],
      ["array", "incomplete_syntax", "missing_array_close", 10, 10],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 10, 10],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 10, 10],
    ],
  },
  {
    name: "the array close at EOF resolves every missing part of a discarded dictionary",
    open: "{a=({k=<0 /*c*/",
    suffix: ");}",
    before: [
      ["data", "incomplete_syntax", "missing_hex_digit", 9, 9],
      ["data", "incomplete_syntax", "missing_data_close", 10, 10],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 15, 15],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 15, 15],
      ["array", "incomplete_syntax", "missing_array_close", 15, 15],
      ["entry", "incomplete_syntax", "missing_entry_terminator", 15, 15],
      ["dictionary", "incomplete_syntax", "missing_dictionary_close", 15, 15],
    ],
  },
]) {
  test(name, () => {
    const closed = open + suffix;
    const byte = Buffer.byteLength(open);
    const completed = assertIncrementalEqualsFresh(
      open,
      [{ byte, deleteBytes: 0, insert: suffix }],
      closed,
    );
    assert.deepEqual(completed.issues, after);
    const recovered = assertIncrementalEqualsFresh(
      closed,
      [{ byte, deleteBytes: suffix.length, insert: "" }],
      open,
    );
    assert.deepEqual(recovered.issues, before);
  });
}

test("closing a string or data after edits changes its lexical boundary", () => {
  for (const [open, close] of [
    ["'", "'"],
    ['"', '"'],
    ["<", ">"],
  ]) {
    checkHistory(`{a=${open}ab`, [
      { startIndex: 6, insert: close },
      { startIndex: 5, insert: "!" },
      { startIndex: 5, deleteCount: 1 },
      { startIndex: 6, deleteCount: 1 },
      { startIndex: 6, insert: `c${close};}` },
    ]);
  }
});

for (const [tail, completion] of [
  ["<0", "1>"],
  ["{b=1", ";}"],
  ["{b={c=<ab", ">;};}"],
]) {
  test(`completing and reopening ${tail} updates the array's discarded field`, () => {
    const initial = `{a=(x,${tail});}`;
    const startIndex = initial.indexOf(")");
    const closed = checkHistory(initial, [{ startIndex, insert: completion }]);
    const [array] = closed.descendantsOfType("array");
    assert.equal(array.childForFieldName("discarded"), null);
    assert.deepEqual(closed.descendantsOfType("syntax_issue"), []);
    const reopened = checkHistory(closed.text, [
      { startIndex, deleteCount: completion.length },
    ]);
    const [restored] = reopened.descendantsOfType("array");
    assert.equal(restored.childForFieldName("discarded")?.text, tail);
    assert.deepEqual(reopened.descendantsOfType("syntax_issue"), []);
  });
}

for (const source of [
  '{a=(1564,"a,b",<0f bd>,{b=x;});}',
  "{a=(x,{b=(<0 /*)*/);c=<ff//tail\n);}",
  "{a=(x,{;b==<0 1);c=({# d e #);}",
  "{a=<#あ#あ 0>;}",
  "{ a=(x,; b=2; }",
  "// !$*UTF8*$!\n{a /* A */ = (b, /* B */); /**/ c;}",
  "{a='ab\\'cd\\n\\1234\\U0123x'; b=App.swift;}",
  '{a="x\n=2;\\"y\n"; b=123;}',
  '{a="abc\n/* marker */=2;}',
  '{a="b\n; c=d=2; e=\\"f\n; g=x y;}',
  "{a='b\r\n; c=\"d\n; =x; e=\\'f\n;}",
  "{a=// x\u2028abc; b=<0 0>; c=foo//bar;}",
  "{a=# # =2; #; #=x; b=(#,x,#);}",
  "{a=b=2; c==<>;;}",
  "{a=b # =2; # c=,x>; d=_value;}",
  "({a=x,b)",
  '({a="x" = 2;},,ab_-c,)',
  "/**/ a=b# c; /**/ 'd' {e=(f;};\n} g=(h);",
  '("x\r\n<ab!c> ,\0, "d")',
]) {
  test(`deleting and restoring every character agrees with a fresh parse of ${JSON.stringify(source)}`, () => {
    const edits = [];
    for (let startIndex = 0; startIndex < source.length; startIndex++) {
      edits.push(
        { startIndex, deleteCount: 1 },
        { startIndex, insert: source[startIndex] },
      );
    }
    checkHistory(source, edits);
  });
}

for (const { name, initial, edits, owner } of [
  {
    name: "after a reused extra value",
    initial: "{} <> ##a b",
    edits: [
      { startIndex: 10, deleteCount: 1, insert: "c" },
      { startIndex: 8, deleteCount: 1 },
    ],
    owner: "property_list",
  },
  {
    name: "after a reused array element",
    initial: "{x=(a,b ##c, d);}",
    edits: [
      { startIndex: 13, deleteCount: 1, insert: "e" },
      { startIndex: 10, deleteCount: 1 },
    ],
    owner: "array",
  },
]) {
  test(`detaching an invalid run from its word ${name} isolates the run`, () => {
    const root = checkHistory(initial, edits);
    const [run] = root.descendantsOfType("invalid_character");
    assert.equal(run.text, "##");
    assert.equal(run.parent?.parent?.parent?.type, owner);
  });
}

test("fixed-seed edits across lexical and container boundaries remain deterministic", () => {
  const initial = '{a=(a,<f0>,"b");x={y=z;};}';
  const seed = 0x4f50454e;
  const operations = 200;
  const alphabet = "ab0F_ <>(){}=\"';,\r\n\0\\/U*#$";
  let state = seed;
  function next(limit) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  }
  const edits = [];
  let length = initial.length;
  for (let i = 0; i < operations; i++) {
    const startIndex = next(length + 1);
    if (startIndex < length && next(2) === 0) {
      edits.push({ startIndex, deleteCount: 1 });
      length--;
    } else {
      edits.push({ startIndex, insert: alphabet[next(alphabet.length)] });
      length++;
    }
  }
  checkHistory(initial, edits);
});

test("UTF-8 byte and UTF-16 code unit edits preserve the same fields and ranges", () => {
  const before = '{a="😀";b=1;}';
  const after = '{a="😀";b=;}';
  const startIndex = before.indexOf("1");
  const root = checkHistory(before, [{ startIndex, deleteCount: 1 }]);
  const edited = assertIncrementalEqualsFresh(
    before,
    [
      {
        byte: Buffer.byteLength(before.slice(0, startIndex)),
        deleteBytes: 1,
        insert: "",
      },
    ],
    after,
  );
  const nodes = [];
  function visit(node, parent, field) {
    const index = nodes.length;
    nodes.push({
      kind: node.type,
      named: node.isNamed,
      field,
      parent,
      start: Buffer.byteLength(after.slice(0, node.startIndex)),
      end: Buffer.byteLength(after.slice(0, node.endIndex)),
    });
    for (const [i, child] of node.children.entries())
      visit(child, index, node.fieldNameForChild(i) ?? null);
  }
  visit(root, null, null);
  assert.deepEqual(nodes, edited.nodes);
});

function quotedBytes(...bytes) {
  return Buffer.concat([
    Buffer.from('{a="'),
    Buffer.from(bytes),
    Buffer.from('";}'),
  ]);
}

for (const { name, initial, edit, after, expected } of [
  {
    name: "splitting a UTF-8 sequence keeps the following bytes inside the string",
    initial: '{a="éz";}',
    edit: { byte: 5, deleteBytes: 1, insert: "" },
    after: quotedBytes(0xc3, 0x7a),
    expected: [["string", "invalid_syntax", "invalid_encoding", 4, 5]],
  },
  {
    name: "replacing a UTF-8 continuation byte extends the preceding encoding error",
    initial: quotedBytes(0xff, 0xc3, 0xa9),
    edit: { byte: 6, deleteBytes: 1, insert: "a" },
    after: quotedBytes(0xff, 0xc3, 0x61),
    expected: [["string", "invalid_syntax", "invalid_encoding", 4, 6]],
  },
  {
    name: "breaking a code point after a Unicode escape marker replaces the missing digits issue",
    initial: '{a="\\Uéz";}',
    edit: { byte: 7, deleteBytes: 1, insert: "" },
    after: quotedBytes(0x5c, 0x55, 0xc3, 0x7a),
    expected: [["unicode_escape", "invalid_syntax", "invalid_encoding", 6, 7]],
  },
  {
    name: "breaking a Unicode line separator extends the line comment across the old boundary",
    initial: "//x\u2028{}\n{}",
    edit: { byte: 5, deleteBytes: 1, insert: "y" },
    after: Buffer.from([
      0x2f, 0x2f, 0x78, 0xe2, 0x80, 0x79, 0x7b, 0x7d, 0x0a, 0x7b, 0x7d,
    ]),
    expected: [["line_comment", "invalid_syntax", "invalid_encoding", 3, 5]],
  },
]) {
  test(name, () => {
    const updated = assertIncrementalEqualsFresh(initial, [edit], after);
    assert.deepEqual(updated.issues, expected);
  });
}

test("layout replacing the document needs no value", () => {
  const root = checkHistory("{}", [
    { startIndex: 0, deleteCount: 2, insert: "/**/" },
    { startIndex: 0, deleteCount: 4, insert: "\n" },
  ]);
  assert.equal(root.childForFieldName("value"), null);
  assert.deepEqual(root.descendantsOfType("syntax_issue"), []);
});

test("deleting the entire document restores the root issue at byte zero", () => {
  const root = checkHistory("", [
    { startIndex: 0, insert: "{}" },
    { startIndex: 0, deleteCount: 2 },
  ]);
  const issue = root.childForFieldName("issue");
  assert.ok(issue);
  assert.equal(issue.type, "syntax_issue");
  assert.deepEqual([issue.startIndex, issue.endIndex], [0, 0]);
  assert.equal(issue.firstNamedChild?.type, "incomplete_syntax");
  assert.equal(issue.firstNamedChild?.firstNamedChild?.type, "missing_value");
});
