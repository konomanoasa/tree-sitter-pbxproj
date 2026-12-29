import assert from "node:assert/strict";
import { test } from "node:test";
import { createParser, parse } from "./support/parser.js";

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

for (const [name, source] of [
  ["a complete entry", "{a=1;}"],
  ["an entry without a terminator", "{a=1"],
  ["a comment before a stray delimiter", "{/*\uD800*/ > a=1;}"],
  ["an escape before a decoding failure", '{a="\\U\uD800";b="\\Ux\uD800";}'],
  ["nested containers with missing parts", "{a=({b=(1 2;},#"],
  ["a non-dictionary root", "(1 2"],
]) {
  test(`field lookup returns only direct children in ${name}`, () => {
    const parser = createParser();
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
