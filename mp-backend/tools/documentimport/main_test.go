package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestDocumentArchive(t *testing.T) {
	for _, tc := range []struct {
		format, body, issue string
		reject              bool
	}{
		{"markdown", "## Topic\r\n\r\n![image](https://example.test/a)", "unsupported_image", false},
		{"rich_text", `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello","marks":[{"type":"underline"}]}]}]}`, "markdown_roundtrip_changed", false},
		{"rich_text", `{"type":"doc","content":[{"type":"unsupported"}]}`, "invalid_rich_text", true},
		{"document", `{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph"}]}}`, "", false},
	} {
		dir := t.TempDir()
		input, archive := filepath.Join(dir, "input"), filepath.Join(dir, "archive")
		if err := os.WriteFile(input, []byte(tc.body), 0600); err != nil {
			t.Fatal(err)
		}
		err := run(tc.format, input, archive)
		if (err != nil) != tc.reject {
			t.Fatal(err)
		}
		if err := run(tc.format, input, archive); err == nil {
			t.Fatal("overwrote an archive")
		}
		original, err := os.ReadFile(filepath.Join(archive, "original"))
		if err != nil || string(original) != tc.body {
			t.Fatal("changed original", err)
		}
		report, err := os.ReadFile(filepath.Join(archive, "report.json"))
		if err != nil || !bytes.Contains(report, []byte(tc.issue)) {
			t.Fatal(string(report), err)
		}
		if _, err := os.Stat(filepath.Join(archive, "document.json")); (err != nil) != tc.reject {
			t.Error(err)
		}
	}
}
