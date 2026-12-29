import Foundation
import SwiftTreeSitter
import TreeSitterPbxproj
import XCTest

final class TreeSitterPbxprojTests: XCTestCase {
  func testParseEmptyInputAndRunHighlights() throws {
    let language = Language(language: tree_sitter_pbxproj())
    let parser = Parser()
    try parser.setLanguage(language)
    let tree = try XCTUnwrap(parser.parse(""))
    _ = try XCTUnwrap(tree.rootNode)

    let query = try Query(language: language, data: bundledHighlights())
    for _ in query.execute(in: tree) {}
  }

  private func bundledHighlights() throws -> Data {
    #if os(macOS)
      let runner = Bundle(for: Self.self).bundleURL
    #else
      let runner = URL(fileURLWithPath: CommandLine.arguments[0])
        .resolvingSymlinksInPath()
    #endif
    let products = runner.deletingLastPathComponent()
    let entries = try FileManager.default.contentsOfDirectory(
      at: products, includingPropertiesForKeys: nil)
    let target = "TreeSitterPbxproj"
    let resources = try XCTUnwrap(
      entries.first {
        $0.deletingPathExtension().lastPathComponent.hasSuffix("_\(target)")
      },
      "Missing \(target) resources in \(products.path)")
    let root = Bundle(url: resources)?.resourceURL ?? resources
    return try Data(
      contentsOf: root.appendingPathComponent("queries/highlights.scm"))
  }
}
