import assert from "node:assert/strict";

export function snapshot(node) {
  return [
    node.type,
    node.isNamed,
    node.isMissing,
    node.startIndex,
    node.endIndex,
    node.startPosition,
    node.endPosition,
    node.children.map((child, index) => [
      node.fieldNameForChild(index),
      snapshot(child),
    ]),
  ];
}

export function parseTrees(stdout, path) {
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

function readRoot(cst, expectedEnd) {
  const root =
    /^[0-9]+:[0-9]+ +- +([0-9]+:[0-9]+) +(•?)([^ \n]+)(?: |\n|$)/.exec(cst);
  assert.ok(root, "parser produced no CST root");
  assert.equal(root[1], expectedEnd, "root must reach the edited source end");
  return { kind: root[3], hasError: root[2] === "•" };
}

function lineOffsets(bytes) {
  const offsets = [0];
  const newlineByte = 0x0a;
  for (const [index, byte] of bytes.entries()) {
    if (byte === newlineByte) offsets.push(index + 1);
  }
  return offsets;
}

function* cstRows(output) {
  for (const line of output.split("\n")) {
    const match = /^([0-9]+:[0-9]+) +- +([0-9]+:[0-9]+)( +)([^\n]*)$/.exec(
      line,
    );
    if (!match) continue;
    const [, start, end, padding, label] = match;
    const recovery = label.startsWith("•");
    const content = recovery ? label.slice(1) : label;
    if (content.startsWith("`")) continue;
    const width = line.indexOf("-") - 1;
    const depth =
      padding.length - Math.max(0, width - end.length) + Number(recovery);
    yield { start, end, depth, content, line, recovery };
  }
}

export function parseCst(cst, source) {
  const bytes = Buffer.from(source);
  const offsets = lineOffsets(bytes);
  const lastRow = offsets.length - 1;
  const root = readRoot(cst, `${lastRow}:${bytes.length - offsets[lastRow]}`);
  assert.ok(root.kind === "property_list" || root.kind === "ERROR", cst);
  const nodes = [];
  const ancestors = [];
  for (const row of cstRows(cst)) {
    const { start, end, content, depth } = row;
    const label =
      /^(?:([a-z_0-9]+): )?•?([a-z_0-9]+|ERROR|MISSING|"(?:[^"\\]|\\.)*")/.exec(
        content,
      );
    if (!label) continue;
    const [, field, kind] = label;
    while (ancestors.at(-1)?.depth >= depth) ancestors.pop();
    const parent = ancestors.at(-1)?.index ?? null;
    if (kind === "ERROR" || kind === "MISSING") {
      ancestors.push({ depth, index: parent });
      continue;
    }
    const [startRow, startColumn] = start.split(":").map(Number);
    const [endRow, endColumn] = end.split(":").map(Number);
    ancestors.push({ depth, index: nodes.length });
    const named = !kind.startsWith('"');
    nodes.push({
      kind: named ? kind : JSON.parse(kind),
      named,
      field: field ?? null,
      parent,
      start: offsets[startRow] + startColumn,
      end: offsets[endRow] + endColumn,
    });
  }
  return { cst, nodes, issues: issues(nodes, cst), hasError: root.hasError };
}

function issues(nodes, cst) {
  return nodes.flatMap((node, index) => {
    if (node.kind !== "syntax_issue") return [];
    const outcome = nodes[index + 1];
    const reason = nodes[index + 2];
    assert.ok(outcome && reason, "missing issue outcome or reason");
    assert.equal(node.field, "issue", cst);
    assert.ok(["invalid_syntax", "incomplete_syntax"].includes(outcome.kind));
    assert.equal(outcome.parent, index);
    assert.equal(reason.parent, index + 1);
    assert.deepEqual(
      [outcome.start, outcome.end, reason.start, reason.end],
      [node.start, node.end, node.start, node.end],
    );
    return [
      [
        nodes[node.parent].kind,
        outcome.kind,
        reason.kind,
        node.start,
        node.end,
      ],
    ];
  });
}
