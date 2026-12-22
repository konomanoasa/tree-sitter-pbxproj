package tree_sitter_pbxproj_test

import (
	"testing"

	grammar "github.com/konomanoasa/tree-sitter-pbxproj/bindings/go"
	sitter "github.com/tree-sitter/go-tree-sitter"
)

func TestParsesPBXProjectPropertyList(t *testing.T) {
	source := []byte(`{a=(App.swift, /* file */ <0f>,"x",);}`)
	language := sitter.NewLanguage(grammar.Language())
	parser := sitter.NewParser()
	defer parser.Close()
	if err := parser.SetLanguage(language); err != nil {
		t.Fatal(err)
	}
	tree := parser.Parse(source, nil)
	if tree == nil {
		t.Fatal("parser returned no tree")
	}
	defer tree.Close()
	root := tree.RootNode()
	if root.Kind() != "property_list" || root.HasError() || root.Utf8Text(source) != string(source) {
		t.Fatalf("expected a complete property_list, got %s", root.ToSexp())
	}
}
