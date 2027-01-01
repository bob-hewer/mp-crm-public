package document

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/utils/jsonutil"
)

func TestFromPlainText(t *testing.T) {
	const literal = "  **bold** <tag> [URL](https://example.org)\r\n\r\nЗадача\r"
	doc, err := FromPlainText(literal)
	if err != nil || len(doc.Doc.Content) != 4 || doc.Text() != "  **bold** <tag> [URL](https://example.org)\n\nЗадача\n" {
		t.Fatal(doc, err)
	}
	if empty, err := FromPlainText(""); err != nil || len(empty.Doc.Content) != 1 || empty.Text() != "" {
		t.Fatal(empty, err)
	}
	for _, invalid := range []string{"a\x00b", strings.Repeat("\n", MaxNodes), strings.Repeat("x", MaxBytes)} {
		if _, err := FromPlainText(invalid); err == nil {
			t.Fatal("expected invalid or oversized document to be rejected")
		}
	}
}

func TestDocumentShapeAndLinks(t *testing.T) {
	const valid = `{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Привет 🌎","marks":[{"type":"link","attrs":{"href":"https://example.test/a"}}]}]}]}}`
	read := func(s string) (Document, error) {
		value, err := jsonutil.ParseObject([]byte(s))
		if err != nil {
			return Document{}, err
		}
		return Parse(value)
	}
	doc, err := read(valid)
	if err != nil || doc.Text() != "Привет 🌎" || doc.Preview() != "Привет 🌎" {
		t.Fatal(doc, err)
	}
	for _, pair := range [][2]string{
		{`"schemaVersion":1`, `"schemaVersion":2`},
		{`"type":"paragraph"`, `"type":"heading"`},
		{`"type":"paragraph"`, `"type":"text"`},
		{`"type":"paragraph"`, `"type":"orderedList"`},
		{`"type":"paragraph"`, `"type":"image"`},
		{`"type":"link"`, `"type":"script"`},
		{`"marks":[`, `"marks":[{"type":"bold"},{"type":"bold"},`},
		{`"text":"Привет 🌎"`, `"text":""`},
		{`"text":"Привет 🌎"`, `"text":"ok","onclick":"bad"`},
		{`"type":"text"`, `"type":"text","content":[]`},
		{"https://example.test/a", "javascript:alert(1)"},
		{"https://example.test/a", "https://user@example.test"},
		{"https://example.test/a", "//example.test"},
		{"https://example.test/a", "data:text/html,test"},
	} {
		if _, err := read(strings.Replace(valid, pair[0], pair[1], 1)); err == nil {
			t.Error(pair)
		}
	}
	for _, bad := range []string{
		strings.Replace(valid, "Привет 🌎", strings.Repeat("x", MaxBytes), 1),
		`{"schemaVersion":1,"doc":{"type":"doc","content":[` + strings.Repeat(`{"type":"paragraph"},`, MaxNodes) + `{"type":"paragraph"}]}}`,
		`{"schemaVersion":1,"doc":{"type":"doc","content":[` + strings.Repeat(`{"type":"blockquote","content":[`, MaxDepth) + `{"type":"paragraph"}` + strings.Repeat("]}", MaxDepth) + `]}}`,
	} {
		if _, err := read(bad); err == nil {
			t.Fatal("unbounded input")
		}
	}
}

func TestMarkdownRoundTripAndLosses(t *testing.T) {
	raw := "# Заголовок\n\n**Жирный** и [ссылка](https://example.test/a)\n\n- One\n- Two\n\n> Note\n"
	got, err := FromMarkdown(raw)
	if err != nil || len(got.Issues) > 0 || got.Text != "Заголовок\nЖирный и ссылка\nOne\nTwo\nNote" {
		t.Fatal(got, err)
	}
	again, err := FromMarkdown(got.Markdown)
	a, _ := json.Marshal(got.Document)
	b, _ := json.Marshal(again.Document)
	if err != nil || string(a) != string(b) {
		t.Error(got.Markdown, string(a), string(b), err)
	}
	for _, raw := range []string{"<script>alert(1)</script>", "![x](https://example.test/a)", "[bad](javascript:alert)", "|a|\n|-|\n|b|"} {
		converted, err := FromMarkdown(raw)
		if err != nil || len(converted.Issues) == 0 {
			t.Error(raw, converted, err)
		}
	}
}

func TestMarkdownFormatting(t *testing.T) {
	for _, tc := range []struct{ source, want string }{
		{"*italics* and ~~strike~~ and `code`", "italics and strike and code"},
		{"- [x] Done\n- [ ] Todo", "Done\nTodo"},
		{"3. First\n4. Second", "First\nSecond"},
		{"```go\nprintln(1)\n```", "println(1)"},
		{"Header\n\n---\n\n**bold**", "Header\n\nbold"},
		{"a  \nb", "a\nb"},
		{"[title](https://example.test/a?x=1&y=2 \"Hello\")", "title"},
		{"&amp; **bold**", "& bold"},
		{"a \\*literal\\* value", "a *literal* value"},
	} {
		out, err := FromMarkdown(tc.source)
		if err != nil || len(out.Issues) > 0 || out.Text != tc.want {
			t.Errorf("%q => %q, Markdown %q, issues %v %v", tc.source, out.Text, out.Markdown, out.Issues, err)
		}
	}
}

func TestDocumentMentionAndPreview(t *testing.T) {
	raw := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"ffffffff-ffff-4fff-8fff-ffffffffffff","label":"Имя"}},{"type":"text","text":" ` + strings.Repeat("💡", PreviewRunes) + `"}]}]}`
	obj, err := jsonutil.ParseObject([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	converted, err := FromLegacy(obj)
	if err != nil || !strings.HasPrefix(converted.Text, "@Имя ") || len([]rune(converted.Preview)) != PreviewRunes || !strings.HasSuffix(converted.Preview, "…") || len(converted.Issues) == 0 {
		t.Fatal(converted, err)
	}
}

// P1: old and new blocks use the same record, search and conversion contract.
func TestDocumentBlocks(t *testing.T) {
	const blocks = `{"schemaVersion":1,"doc":{"type":"doc","content":[
 {"type":"columns","content":[
   {"type":"column","content":[{"type":"paragraph","content":[{"type":"text","text":"Left"}]}]},
   {"type":"column","content":[{"type":"table","content":[
      {"type":"tableRow","content":[{"type":"tableHeader","content":[{"type":"paragraph","content":[{"type":"text","text":"Right"}]}]}]},
      {"type":"tableRow","content":[{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"Cell"}]}]}]}]}]}]},
 {"type":"codeBlock","attrs":{"language":"go"},"content":[{"type":"text","text":"    code"}]},
 {"type":"media","attrs":{"kind":"image","src":"https://example.org/image.jpg"}},
 {"type":"media","attrs":{"kind":"audio","fileId":"ffffffff-ffff-4fff-8fff-ffffffffffff"}},
 {"type":"media","attrs":{"kind":"video","fileId":"ffffffff-ffff-4fff-8fff-ffffffffffff"}},
 {"type":"youtube","attrs":{"videoId":"abcdefghijk"}}
]}}`
	value, err := jsonutil.ParseObject([]byte(blocks))
	if err != nil {
		t.Fatal(err)
	}
	got, err := FromDocument(value)
	if err != nil || got.Preview != "Left Right Cell code" || len(got.Issues) == 0 || !strings.Contains(got.Markdown, "    code") {
		t.Fatal(got, err)
	}
	for _, pair := range [][2]string{
		{"abcdefghijk", "https://evil.test/"},
		{"image.jpg", "bad\\\\url"},
		{"https://example.org/image.jpg", "data:image/png;base64,abc"},
		{"https://example.org/image.jpg", "javascript:alert(1)"},
		{"https://example.org/image.jpg", "/records/Task/ffffffff-ffff-4fff-8fff-ffffffffffff"},
		{"ffffffff-ffff-4fff-8fff-ffffffffffff", "file"},
		{`"kind":"audio"`, `"kind":"audio","src":"https://example.org/song"`},
		{`"tableCell"`, `"tableCell","attrs":{"colspan":2}`},
		{`"column"`, `"paragraph"`},
		{`"type":"tableCell"`, `"type":"tableCell","content":[{"type":"paragraph"}]},{"type":"tableCell"`},
	} {
		v, e := jsonutil.ParseObject([]byte(strings.Replace(blocks, pair[0], pair[1], 1)))
		if e != nil {
			t.Fatal(e)
		}
		if _, e = Parse(v); e == nil {
			t.Error(pair)
		}
	}
}
