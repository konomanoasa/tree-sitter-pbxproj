import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import Parser from "tree-sitter";
import language from "../bindings/node/index.js";
import { createTreeSitter } from "../scripts/tree-sitter.js";
import { createParser } from "./support/parser.js";

const runner = createTreeSitter();
after(() => runner.close());

const commandTimeoutMs = 60_000;
const firstThemeColor = 17;
const newlineByte = 0x0a;

function decodeEntities(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function renderedCaptures(html, source) {
  const start = html.indexOf("<pre><code>");
  const end = html.indexOf("</code></pre>");
  assert.ok(start >= 0 && end >= start, html);
  const content = html.slice(start + "<pre><code>".length, end);
  const stack = [];
  const captures = [];
  let text = "";
  for (const part of content.matchAll(
    /<span class='([^']*)'>|<[/]span>|([^<]+)/g,
  )) {
    if (part[1] !== undefined) stack.push(part[1].replaceAll(" ", "."));
    else if (part[0] === "</span>") assert.notEqual(stack.pop(), undefined);
    else {
      const decoded = decodeEntities(part[2]);
      text += decoded;
      captures.push(
        ...Array(Buffer.byteLength(decoded)).fill(stack.at(-1) ?? ""),
      );
    }
  }
  assert.equal(stack.length, 0, "unclosed highlight span");
  assert.equal(
    text.replace(/\n$/, ""),
    source.replace(/\n$/, ""),
    "rendered source differs from the input",
  );
  return captures;
}

function createHighlighter(captureNames) {
  const { directory, configPath } = runner;
  const capturePath = join(directory, "captures.txt");
  writeFileSync(
    configPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      theme: Object.fromEntries(
        captureNames.map((name, index) => [name, index + firstThemeColor]),
      ),
    }),
  );
  writeFileSync(capturePath, `${captureNames.join("\n")}\n`);

  return (scope, source) => {
    const path = join(directory, "highlight.txt");
    writeFileSync(path, source);
    const parsed = assertCommand(["parse", "--cst", "--scope", scope, path]);
    assert.doesNotMatch(parsed, /^[0-9: \t-]+•/m, parsed);
    const captures = renderedCaptures(
      assertCommand([
        "highlight",
        "--check",
        "--captures-path",
        capturePath,
        "--config-path",
        configPath,
        "--html",
        "--layout",
        "fragment",
        "--style",
        "classes",
        "--scope",
        scope,
        path,
      ]),
      source,
    );
    for (const capture of captures) {
      assert.ok(
        capture === "" || captureNames.includes(capture),
        `unexpected final capture: ${capture}`,
      );
    }
    return captures;
  };
}

function assertCaptures(source, actual, ranges) {
  const bytes = Buffer.from(source);
  const expected = Array(bytes.length).fill("");
  let previousEnd = 0;
  for (const [start, end, capture] of ranges) {
    assert.ok(
      Number.isSafeInteger(start) && start >= previousEnd,
      "expected ranges must be ordered and disjoint",
    );
    assert.ok(
      Number.isSafeInteger(end) && end > start && end <= bytes.length,
      "expected range exceeds source bytes",
    );
    expected.fill(capture, start, end);
    previousEnd = end;
  }
  for (const [index, byte] of bytes.entries()) {
    if (byte !== newlineByte)
      assert.equal(
        actual[index],
        expected[index],
        `byte ${index} in ${JSON.stringify(source)}`,
      );
  }
}

const captureNames = [
  "comment",
  "property",
  "punctuation.bracket",
  "punctuation.delimiter",
  "string",
  "string.escape",
  "string.special",
];
const highlight = createHighlighter(captureNames);

function assertCommand(arguments_) {
  const result = runner.run(arguments_, {
    timeout: commandTimeoutMs,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /Non-standard highlight captures/);
  return result.stdout;
}

const finalCaptureCases = [
  {
    name: "the same word is a property in key position and a string in value position",
    source: "{a=a;}",
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "property"],
      [2, 3, "punctuation.delimiter"],
      [3, 4, "string"],
      [4, 5, "punctuation.delimiter"],
      [5, 6, "punctuation.bracket"],
    ],
  },
  {
    name: "digits in quoted keys and numeric values stay distinct",
    source: '{"12"=12;}',
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "punctuation.delimiter"],
      [2, 4, "property"],
      [4, 6, "punctuation.delimiter"],
      [6, 8, "string"],
      [8, 9, "punctuation.delimiter"],
      [9, 10, "punctuation.bracket"],
    ],
  },
  {
    name: "a discarded dictionary keeps its key, data digits and trailing comment highlighted",
    source: "{a=({b=<0 /*t*/);}",
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "property"],
      [2, 3, "punctuation.delimiter"],
      [3, 5, "punctuation.bracket"],
      [5, 6, "property"],
      [6, 7, "punctuation.delimiter"],
      [7, 8, "punctuation.bracket"],
      [8, 9, "string.special"],
      [10, 15, "comment"],
      [15, 16, "punctuation.bracket"],
      [16, 17, "punctuation.delimiter"],
      [17, 18, "punctuation.bracket"],
    ],
  },
  {
    name: "the ignored rest of a document without outer braces is uncolored",
    source: "a=1; ) b=2;",
    captures: [
      [0, 1, "property"],
      [1, 2, "punctuation.delimiter"],
      [2, 3, "string"],
      [3, 4, "punctuation.delimiter"],
    ],
  },
  {
    name: "a missing value leaves its delimiters and space intact",
    source: "{a= ;}",
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "property"],
      [2, 3, "punctuation.delimiter"],
      [4, 5, "punctuation.delimiter"],
      [5, 6, "punctuation.bracket"],
    ],
  },
  {
    name: "invalid data bytes and layout are uncolored while extra commas retain their role",
    source: '{x=(<0f !d>,,"a,b",);}',
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "property"],
      [2, 3, "punctuation.delimiter"],
      [3, 5, "punctuation.bracket"],
      [5, 7, "string.special"],
      [9, 10, "string.special"],
      [10, 11, "punctuation.bracket"],
      [11, 14, "punctuation.delimiter"],
      [14, 17, "string"],
      [17, 19, "punctuation.delimiter"],
      [19, 20, "punctuation.bracket"],
      [20, 21, "punctuation.delimiter"],
      [21, 22, "punctuation.bracket"],
    ],
  },
  {
    name: "line and block comment markers and text stay distinct from a shorthand key",
    source: "// head\n{A /*ID*/;}",
    captures: [
      [0, 7, "comment"],
      [8, 9, "punctuation.bracket"],
      [9, 10, "property"],
      [11, 17, "comment"],
      [17, 18, "punctuation.delimiter"],
      [18, 19, "punctuation.bracket"],
    ],
  },
  {
    name: "simple and numeric escapes override key and value content",
    source: "{'a\\n'= '\\123\\U41';}",
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "punctuation.delimiter"],
      [2, 3, "property"],
      [3, 5, "string.escape"],
      [5, 7, "punctuation.delimiter"],
      [8, 9, "punctuation.delimiter"],
      [9, 17, "string.escape"],
      [17, 19, "punctuation.delimiter"],
      [19, 20, "punctuation.bracket"],
    ],
  },
  {
    name: "an unterminated string retains the opening quote, content and dangling backslash",
    source: "{a='abc\\",
    captures: [
      [0, 1, "punctuation.bracket"],
      [1, 2, "property"],
      [2, 4, "punctuation.delimiter"],
      [4, 7, "string"],
      [7, 8, "string.escape"],
    ],
  },
];
for (const { name, source, captures } of finalCaptureCases) {
  test(name, () =>
    assertCaptures(source, highlight("source.pbxproj", source), captures),
  );
}

test("removing and restoring a value updates the final capture without changing the key", () => {
  const parser = createParser();
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  function captures(tree) {
    const result = new Map();
    for (const { name, node } of query.captures(tree.rootNode)) {
      result.set(node.startIndex, [node.text, name]);
    }
    return result;
  }
  let tree = parser.parse("{a=a;}");
  for (const { source, oldEndIndex, newEndIndex } of [
    { source: "{a=;}", oldEndIndex: 4, newEndIndex: 3 },
    { source: "{a=a;}", oldEndIndex: 3, newEndIndex: 4 },
  ]) {
    tree.edit({
      startIndex: 3,
      oldEndIndex,
      newEndIndex,
      startPosition: { row: 0, column: 3 },
      oldEndPosition: { row: 0, column: oldEndIndex },
      newEndPosition: { row: 0, column: newEndIndex },
    });
    tree = parser.parse(source, tree);
    const actual = captures(tree);
    assert.deepEqual(actual, captures(parser.parse(source)));
    assert.deepEqual(actual.get(1), ["a", "property"]);
    assert.deepEqual(
      actual.get(3),
      newEndIndex === 3 ? [";", "punctuation.delimiter"] : ["a", "string"],
    );
  }
});
