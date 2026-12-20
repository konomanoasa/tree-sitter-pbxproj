import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before } from "node:test";
import { buildParser, createTreeSitter } from "../../scripts/tree-sitter.js";
import { parseCst } from "./cst.js";

const runner = createTreeSitter();
after(() => runner.close());

const parseTimeoutMs = 30_000;

let library;
before(() => {
  library = buildParser(runner);
});

function trees(stdout, path) {
  const parsed = [];
  let lines = [];
  for (const line of stdout.split("\n")) {
    if (
      line.startsWith(path) &&
      /^[ \t]+Parse:[ \t]/.test(line.slice(path.length))
    ) {
      parsed.push(lines.join("\n"));
      lines = [];
    } else if (!/^[ \t]*Edit:[ \t]/.test(line)) {
      lines.push(line);
    }
  }
  return parsed;
}

function applyEdits(source, edits) {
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

function parse(source, edits = []) {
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
  let bytes = Buffer.from(source);
  for (const { byte, deleteBytes, insert } of edits) {
    bytes = applyEdits(bytes, [{ byte, deleteBytes, insert }]);
    args.push("--edits", `${byte} ${deleteBytes} ${insert}`);
  }
  const repeated = edits.length === 0;
  if (repeated) args.push(path);
  const result = runner.run(args, { timeout: parseTimeoutMs });
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  const parsed = trees(result.stdout, path);
  assert.equal(parsed.length, repeated ? 2 : 1, result.stdout + result.stderr);
  if (repeated) {
    assert.equal(parsed[1], parsed[0], "a repeated fresh parse must match");
  }
  const cst = parsed[0];
  const tree = parseCst(cst, bytes);
  if (!tree.hasError)
    assert.equal(result.status, 0, result.stdout + result.stderr);
  return tree;
}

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

export { applyEdits, assertIncrementalEqualsFresh, parse };
