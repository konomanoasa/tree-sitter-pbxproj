import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-pbxproj";
import Parser from "tree-sitter";

test("Node.js language parses PBXProj with the scanner and exposes node metadata", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = '{a=(App.swift, /* file */ <0f>,"x",);}';
  const root = parser.parse(source).rootNode;
  assert.equal(root.type, "property_list");
  assert.equal(root.hasError, false);
  assert.equal(root.text, source);
  assert.equal(root.descendantsOfType("syntax_issue").length, 0);
  assert.ok(
    language.nodeTypeInfo.some(
      (node) => node.type === "property_list" && node.named,
    ),
  );
});

test("Node.js packaged highlights capture dictionary keys", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  const root = parser.parse("{a=1;}").rootNode;
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  assert.deepEqual(
    query
      .captures(root)
      .filter(({ name }) => name === "property")
      .map(({ name, node }) => [name, node.text]),
    [["property", "a"]],
  );
});
