package document

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	ext "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"

	"mpcrm/internal/utils/jsonutil"
)

// Parse Markdown as a syntax tree only. There is no HTML rendering, link
// fetch or execution of embedded code in any conversion direction.
var markdown = goldmark.New(goldmark.WithExtensions(extension.Strikethrough, extension.TaskList, extension.Table))

type Conversion struct {
	Document Document `json:"document"`
	Markdown string   `json:"markdown"`
	Text     string   `json:"text"`
	Preview  string   `json:"preview"`
	Issues   []string `json:"issues"`
}

type importer struct {
	input  []byte
	issues []string
	nodes  int
}

func (im *importer) report(code string) {
	if !slices.Contains(im.issues, code) {
		im.issues = append(im.issues, code)
	}
}

func FromMarkdown(raw string) (Conversion, error) {
	doc, issues, err := importMarkdown(raw)
	if err != nil {
		return Conversion{}, err
	}
	return convert(doc, issues), nil
}

func FromDocument(value any) (Conversion, error) {
	doc, err := Parse(value)
	if err != nil {
		return Conversion{}, err
	}
	return convert(doc, nil), nil
}

// Legacy Tiptap exports used the bare root. This is intentionally separate
// from record writes so unsupported original data cannot be silently replaced.
func FromLegacy(value any) (Conversion, error) {
	return FromDocument(map[string]any{"schemaVersion": Version, "doc": value})
}

func convert(doc Document, issues []string) Conversion {
	out := Conversion{Document: doc, Text: doc.Text(), Preview: doc.Preview(), Issues: append([]string{}, issues...)}
	out.Markdown = renderBlock(doc.Doc)
	if len(out.Markdown) > MaxMarkdownBytes {
		out.Markdown = ""
		out.Issues = append(out.Issues, "markdown_too_large")
		return out
	}
	// Markdown cannot represent every Tiptap mark, attribute or node boundary.
	// Keep the canonical value even when an editor round trip would be lossy.
	other, losses, err := importMarkdown(out.Markdown)
	before, _ := json.Marshal(doc)
	after, _ := json.Marshal(other)
	if err != nil || len(losses) > 0 || !bytes.Equal(before, after) {
		out.Issues = append(out.Issues, "markdown_roundtrip_changed")
	}
	return out
}

func importMarkdown(raw string) (Document, []string, error) {
	if len(raw) > MaxMarkdownBytes || !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return Document{}, nil, ErrInvalid
	}
	im := importer{input: []byte(raw)}
	root := markdown.Parser().Parse(text.NewReader(im.input))
	node, err := im.block(root, 1)
	if err != nil {
		return Document{}, nil, err
	}
	encoded, err := json.Marshal(Document{Version, node})
	if err != nil || len(encoded) > MaxBytes {
		return Document{}, nil, ErrInvalid
	}
	input, err := jsonutil.ParseObject(encoded)
	if err != nil {
		return Document{}, nil, ErrInvalid
	}
	doc, err := Parse(input)
	return doc, im.issues, err
}

func textNode(s string, marks []Mark) Node {
	return Node{Type: "text", Text: s, Marks: slices.Clone(marks)}
}

func (im *importer) block(raw ast.Node, depth int) (Node, error) {
	im.nodes++
	if depth > MaxDepth || im.nodes > MaxNodes {
		return Node{}, ErrInvalid
	}
	var n Node
	switch v := raw.(type) {
	case *ast.Document:
		n.Type = "doc"
	case *ast.Blockquote:
		n.Type = "blockquote"
	case *ast.List:
		n.Type = "bulletList"
		if v.IsOrdered() {
			n.Type = "orderedList"
			n.Attrs = map[string]any{"start": v.Start}
		} else if checkbox(raw.FirstChild()) != nil {
			n.Type = "taskList"
		}
	case *ast.ListItem:
		n.Type = "listItem"
		if check := checkbox(v); check != nil {
			n.Type = "taskItem"
			n.Attrs = map[string]any{"checked": check.IsChecked}
		}
	case *ast.Paragraph, *ast.TextBlock:
		n.Type = "paragraph"
	case *ast.Heading:
		n.Type = "heading"
		n.Attrs = map[string]any{"level": v.Level}
	case *ast.ThematicBreak:
		return Node{Type: "horizontalRule"}, nil
	case *ast.CodeBlock, *ast.FencedCodeBlock:
		n.Type = "codeBlock"
		if code, ok := raw.(*ast.FencedCodeBlock); ok && code.Info != nil {
			info := string(code.Info.Text(im.input))
			if language.MatchString(info) {
				n.Attrs = map[string]any{"language": info}
			} else {
				im.report("unsupported_code_info")
			}
		}
		if s := strings.TrimSuffix(string(raw.Lines().Value(im.input)), "\n"); s != "" {
			n.Content = []Node{textNode(s, nil)}
		}
		return n, nil
	default:
		switch raw.(type) {
		case *ast.HTMLBlock:
			im.report("unsupported_html")
		case *ext.Table:
			im.report("unsupported_table")
		default:
			im.report("unsupported_block")
		}
		// Unsupported blocks remain literal text, never executable markup.
		n.Type = "paragraph"
		if s := string(raw.Text(im.input)); s != "" {
			n.Content = []Node{textNode(s, nil)}
		}
		return n, nil
	}
	if n.Type == "paragraph" || n.Type == "heading" {
		content, err := im.inline(raw, nil, depth+1)
		n.Content = content
		return n, err
	}
	for child := raw.FirstChild(); child != nil; child = child.NextSibling() {
		item, err := im.block(child, depth+1)
		if err != nil {
			return Node{}, err
		}
		if n.Type == "taskList" && item.Type == "listItem" {
			im.report("mixed_task_list")
			item.Type = "taskItem"
			item.Attrs = map[string]any{"checked": false}
		} else if (n.Type == "orderedList" || n.Type == "bulletList") && item.Type == "taskItem" {
			im.report("mixed_task_list")
			item.Type = "listItem"
			item.Attrs = nil
		}
		n.Content = append(n.Content, item)
	}
	if n.Type == "listItem" || n.Type == "taskItem" {
		if len(n.Content) == 0 || n.Content[0].Type != "paragraph" {
			n.Content = append([]Node{{Type: "paragraph"}}, n.Content...)
		}
	}
	if len(n.Content) == 0 {
		n.Content = []Node{{Type: "paragraph"}}
	}
	return n, nil
}

func checkbox(item ast.Node) *ext.TaskCheckBox {
	if item == nil || item.FirstChild() == nil {
		return nil
	}
	box, _ := item.FirstChild().FirstChild().(*ext.TaskCheckBox)
	return box
}

func plain(raw []byte) string {
	return string(util.ResolveEntityNames(util.ResolveNumericReferences(util.UnescapePunctuations(raw))))
}

func (im *importer) inline(raw ast.Node, marks []Mark, depth int) ([]Node, error) {
	if depth > MaxDepth {
		return nil, ErrInvalid
	}
	var out []Node
	for child := raw.FirstChild(); child != nil; child = child.NextSibling() {
		im.nodes++
		if im.nodes > MaxNodes {
			return nil, ErrInvalid
		}
		var mark Mark
		var value string
		var hard bool
		switch v := child.(type) {
		case *ast.Text:
			value = plain(v.Value(im.input))
			if v.SoftLineBreak() {
				value += " "
			}
			hard = v.HardLineBreak()
		case *ast.String:
			value = string(v.Value)
		case *ast.Emphasis:
			mark.Type = "italic"
			if v.Level == 2 {
				mark.Type = "bold"
			}
		case *ext.Strikethrough:
			mark.Type = "strike"
		case *ext.TaskCheckBox:
			continue
		case *ast.CodeSpan:
			if len(marks) > 0 {
				im.report("nested_code_marks")
			}
			value = strings.ReplaceAll(string(v.Text(im.input)), "\n", " ")
			if value != "" {
				out = append(out, textNode(value, []Mark{{Type: "code"}}))
			}
			continue
		case *ast.Link:
			href := plain(v.Destination)
			if safeLink(href) {
				mark = Mark{"link", map[string]any{"href": href}}
				if len(v.Title) > 0 {
					mark.Attrs["title"] = plain(v.Title)
				}
			} else {
				im.report("unsupported_link")
			}
		case *ast.AutoLink:
			href := string(v.URL(im.input))
			value = string(v.Label(im.input))
			if safeLink(href) {
				out = append(out, textNode(value, append(marks, Mark{"link", map[string]any{"href": href}})))
				continue
			}
			im.report("unsupported_link")
		case *ast.RawHTML:
			im.report("unsupported_html")
			value = string(v.Text(im.input))
		case *ast.Image:
			im.report("unsupported_image")
			value = string(v.Text(im.input))
		default:
			im.report("unsupported_inline")
			value = string(child.Text(im.input))
		}
		if value != "" {
			out = append(out, textNode(value, marks))
		}
		if hard {
			out = append(out, Node{Type: "hardBreak"})
		}
		if child.HasChildren() && value == "" {
			nested := marks
			if mark.Type != "" {
				if slices.ContainsFunc(marks, func(m Mark) bool { return m.Type == mark.Type }) {
					im.report("repeated_mark")
				} else {
					nested = append(nested, mark)
				}
			}
			more, err := im.inline(child, nested, depth+1)
			if err != nil {
				return nil, err
			}
			out = append(out, more...)
		}
	}
	return out, nil
}
