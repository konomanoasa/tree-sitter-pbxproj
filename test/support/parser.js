import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import Parser from "tree-sitter";
import language from "../../bindings/node/index.js";
import { buildParser, createTreeSitter } from "../../scripts/tree-sitter.js";
import { parseCst, parseTrees } from "./cst.js";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(language);
  return parser;
}

export function applyEdits(source, edits) {
  let bytes = Buffer.from(source);
  for (const edit of edits) {
    const { byte, deleteBytes, insert } = edit;
    const description = JSON.stringify(edit);
    assert.ok(
      Number.isSafeInteger(byte) && byte >= 0,
      `invalid byte offset: ${description}`,
    );
    assert.ok(
      Number.isSafeInteger(deleteBytes) && deleteBytes >= 0,
      `invalid deletion length: ${description}`,
    );
    assert.equal(typeof insert, "string", `invalid insertion: ${description}`);
    assert.ok(
      byte <= bytes.length && deleteBytes <= bytes.length - byte,
      `edit exceeds ${bytes.length} source bytes: ${description}`,
    );
    bytes = Buffer.concat([
      bytes.subarray(0, byte),
      Buffer.from(insert),
      bytes.subarray(byte + deleteBytes),
    ]);
  }
  return bytes;
}

function formatEdit({ byte, deleteBytes, insert }) {
  return `${byte} ${deleteBytes} ${insert}`;
}

let runner;
let library;
after(() => runner?.close());

const commandTimeoutMs = 30_000;

function runParserCommand(args) {
  const result = runner.run(args, {
    timeout: commandTimeoutMs,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(
    result.status === 0 || result.status === 1,
    (result.stdout ?? "") + result.stderr,
  );
  return result;
}

export function parse(source, edits = []) {
  runner ??= createTreeSitter();
  library ??= buildParser(runner);
  const bytes = applyEdits(source, edits);
  using directory = mkdtempDisposableSync(join(runner.directory, "input-"));
  const path = join(directory.path, "input.pbxproj");
  writeFileSync(path, source);
  const args = [
    "parse",
    "--encoding",
    "utf8",
    "--cst",
    "--time",
    "--lib-path",
    library,
    "--lang-name",
    "pbxproj",
    path,
  ];
  for (const edit of edits) args.push("--edits", formatEdit(edit));
  const repeated = edits.length === 0;
  if (repeated) args.push(path);
  const result = runParserCommand(args);
  const parsed = parseTrees(result.stdout, path);
  assert.equal(parsed.length, repeated ? 2 : 1, result.stdout + result.stderr);
  if (repeated) {
    assert.equal(parsed[1], parsed[0], "a repeated fresh parse must match");
  }
  const tree = parseCst(parsed[0], bytes);
  if (!tree.hasError)
    assert.equal(result.status, 0, result.stdout + result.stderr);
  return tree;
}
