// Command documentimport archives one source and converts it offline. It
// never opens the CRM database or replaces an existing record.
package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"

	"mpcrm/internal/core/document"
	"mpcrm/internal/utils/jsonutil"
)

func main() {
	format := flag.String("format", "", "markdown, rich_text or document")
	input := flag.String("input", "", "source file")
	output := flag.String("output", "", "new private archive directory")
	flag.Parse()
	if err := run(*format, *input, *output); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

type report struct {
	Format    string   `json:"format"`
	SHA256    string   `json:"sha256"`
	Converted bool     `json:"converted"`
	Issues    []string `json:"issues"`
}

func run(format, input, output string) error {
	if input == "" || output == "" || !slices.Contains([]string{"markdown", "rich_text", "document"}, format) {
		return errors.New("expected -input, -output and -format markdown, rich_text or document")
	}
	info, err := os.Stat(input)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("expected a regular source file")
	}
	source, err := os.Open(input)
	if err != nil {
		return err
	}
	defer source.Close()
	if err = os.Mkdir(output, 0700); err != nil {
		return err
	}
	original := filepath.Join(output, "original")
	hash := sha256.New()
	file, err := os.OpenFile(original, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	size, copyErr := io.Copy(io.MultiWriter(file, hash), source)
	if err = errors.Join(copyErr, file.Sync(), file.Close()); err != nil {
		return err
	}
	result := report{Format: format, SHA256: fmt.Sprintf("%x", hash.Sum(nil))}
	write := func(name string, data []byte) error {
		return os.WriteFile(filepath.Join(output, name), data, 0600)
	}
	saveReport := func() error {
		data, err := json.MarshalIndent(result, "", "  ")
		if err != nil {
			return err
		}
		return write("report.json", data)
	}
	limit := int64(document.MaxBytes)
	if format == "markdown" {
		limit = document.MaxMarkdownBytes
	}
	if size > limit {
		result.Issues = []string{"source_too_large"}
		return errors.Join(document.ErrInvalid, saveReport())
	}
	// Read the archived bytes, even if the input changed during conversion.
	raw, err := os.ReadFile(original)
	if err != nil {
		return err
	}
	var converted document.Conversion
	if format == "markdown" {
		converted, err = document.FromMarkdown(string(raw))
	} else {
		var obj map[string]any
		obj, err = jsonutil.ParseObject(raw)
		if err == nil {
			if format == "rich_text" {
				converted, err = document.FromLegacy(obj)
			} else {
				converted, err = document.FromDocument(obj)
			}
		}
	}
	if err != nil {
		result.Issues = []string{"invalid_" + format}
		return errors.Join(document.ErrInvalid, saveReport())
	}
	data, err := json.Marshal(converted.Document)
	if err != nil {
		return err
	}
	if err = write("document.json", data); err != nil {
		return err
	}
	if !slices.Contains(converted.Issues, "markdown_too_large") {
		if err = write("document.md", []byte(converted.Markdown)); err != nil {
			return err
		}
	}
	result.Converted = true
	result.Issues = converted.Issues
	return saveReport()
}
