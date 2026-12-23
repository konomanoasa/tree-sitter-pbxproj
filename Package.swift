// swift-tools-version: 6.0

import PackageDescription

let package = Package(
  name: "TreeSitterPbxproj",
  products: [
    .library(name: "TreeSitterPbxproj", targets: ["TreeSitterPbxproj"])
  ],
  dependencies: [
    .package(
      url: "https://github.com/tree-sitter/swift-tree-sitter", exact: "0.10.0")
  ],
  targets: [
    .target(
      name: "TreeSitterPbxproj",
      path: ".",
      sources: ["src/parser.c", "src/scanner.c"],
      resources: [.copy("queries")],
      publicHeadersPath: "bindings/swift",
      cSettings: [.headerSearchPath("src")]
    ),
    .testTarget(
      name: "TreeSitterPbxprojTests",
      dependencies: [
        "TreeSitterPbxproj",
        .product(name: "SwiftTreeSitter", package: "swift-tree-sitter"),
      ],
      path: "test/swift",
      exclude: ["build.test.js"]
    ),
  ],
  cLanguageStandard: .c17
)
