import assert from "node:assert/strict";
import { test } from "node:test";
import Parser from "tree-sitter";
import language from "../bindings/node/index.js";
import { parse } from "./support/parser.js";

test("all non-layout bytes in an Xcode project belong to ordered leaves", () => {
  const source = `// !$*UTF8*$!
{
  archiveVersion = 1;
  classes = {};
  objectVersion = 56;
  objects = {

/* Begin PBXFileReference section */
    000000000000000000000003 /* App.swift */ = {
      isa = PBXFileReference;
      lastKnownFileType = sourcecode.swift;
      path = App.swift;
      sourceTree = "<group>";
    };
/* End PBXFileReference section */

/* Begin PBXGroup section */
    000000000000000000000002 /* App */ = {
      isa = PBXGroup;
      children = (000000000000000000000003 /* App.swift */,);
      name = App;
      sourceTree = "<group>";
    };
/* End PBXGroup section */

/* Begin PBXProject section */
    000000000000000000000001 /* Project object */ = {
      isa = PBXProject;
      buildConfigurationList = 000000000000000000000004;
      compatibilityVersion = "Xcode 14.0";
      developmentRegion = en;
      knownRegions = (en, Base,);
      mainGroup = 000000000000000000000002 /* App */;
      projectDirPath = "";
      projectRoot = "";
      targets = ();
    };
/* End PBXProject section */

/* Begin XCBuildConfiguration section */
    000000000000000000000005 /* Debug */ = {
      isa = XCBuildConfiguration;
      buildSettings = {
        PRODUCT_NAME = "$(TARGET_NAME)";
        SWIFT_VERSION = 5.0;
      };
      name = Debug;
    };
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
    000000000000000000000004 = {
      isa = XCConfigurationList;
      buildConfigurations = (000000000000000000000005 /* Debug */,);
      defaultConfigurationIsVisible = 0;
      defaultConfigurationName = Debug;
    };
/* End XCConfigurationList section */
  };
  rootObject = 000000000000000000000001 /* Project object */;
}
`;
  const tree = parse(source);
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, []);
  const bytes = Buffer.from(source);
  const projectId = "000000000000000000000001";
  const fields = [];
  let end = 0;
  for (const [index, node] of tree.nodes.entries()) {
    if (tree.nodes[index + 1]?.parent === index) continue;
    assert.ok(node.start >= end && node.end > node.start, node.kind);
    assert.match(bytes.toString("utf8", end, node.start), /^\s*$/);
    const text = bytes.toString("utf8", node.start, node.end);
    if (!node.named) assert.equal(node.kind, text);
    if (text === projectId) fields.push(tree.nodes[node.parent].field);
    end = node.end;
  }
  assert.match(bytes.toString("utf8", end), /^\s*$/);
  assert.deepEqual(fields, ["key", "value"]);
});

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

test("undecodable input alone does not establish a non-dictionary root", () => {
  const expected = [
    ["property_list", "invalid_syntax", "invalid_encoding", 0, 1],
    ["property_list", "incomplete_syntax", "missing_value", 1, 1],
  ];
  const tree = parse(Buffer.from([0xff]));
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, expected);
  const parser = new Parser();
  parser.setLanguage(language);
  for (const source of ["\uD800", "\uDC00"]) {
    assert.deepEqual(utf16Issues(parser.parse(source).rootNode), expected);
  }
  assert.deepEqual(parse(Buffer.from([0xff, 0x61])).issues, [
    ["property_list", "invalid_syntax", "invalid_root", 0, 2],
    ["string", "invalid_syntax", "invalid_encoding", 0, 1],
  ]);
});

test("an invalid character keeps the root position beside a decoding failure", () => {
  const tree = parse(Buffer.from([0x23, 0x20, 0xff]));
  assert.equal(tree.hasError, false, tree.cst);
  assert.deepEqual(tree.issues, [
    ["property_list", "invalid_syntax", "invalid_root", 0, 1],
    ["string", "invalid_syntax", "invalid_character", 0, 1],
    ["property_list", "invalid_syntax", "invalid_encoding", 2, 3],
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

for (const [name, source] of [
  ["a complete entry", "{a=1;}"],
  ["an entry without a terminator", "{a=1"],
  ["a comment before a stray delimiter", "{/*\uD800*/ > a=1;}"],
  ["an escape before a decoding failure", '{a="\\U\uD800";b="\\Ux\uD800";}'],
  ["nested containers with missing parts", "{a=({b=(1 2;},#"],
  ["a non-dictionary root", "(1 2"],
]) {
  test(`field lookup returns only direct children in ${name}`, () => {
    const parser = new Parser();
    parser.setLanguage(language);
    const nodes = [parser.parse(source).rootNode];
    for (const node of nodes) {
      for (const field of ["issue", "key", "value"]) {
        const direct = node.children.find(
          (_, index) => node.fieldNameForChild(index) === field,
        );
        assert.equal(
          node.childForFieldName(field)?.id,
          direct?.id,
          `${node.type}.${field}`,
        );
      }
      nodes.push(...node.children);
    }
  });
}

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
    const parser = new Parser();
    parser.setLanguage(language);
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, root.toString());
    assert.deepEqual(utf16Issues(root), expected);
  });
}

test("UTF-16 chunks ending inside a surrogate pair keep the escaped character whole", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  for (const bufferSize of [2, 3]) {
    const root = parser.parse('{a="\\\u{1F600}";}', null, {
      bufferSize,
    }).rootNode;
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
