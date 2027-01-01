// Package document owns the versioned Tiptap value shared by record fields,
// the browser editor and the offline document importer.
package document

import (
	"encoding/json"
	"errors"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/records/identity"
)

const (
	Version  = 1
	MaxBytes = 1_000_000
	MaxNodes = 10_000
	// Leave room for content arrays, mark attributes and record envelopes
	// within the shared JSON container-depth budget.
	MaxDepth         = 12
	PreviewRunes     = 160
	MaxMarkdownBytes = 128 << 10
)

var ErrInvalid = errors.New("invalid document")

type Document struct {
	SchemaVersion int  `json:"schemaVersion"`
	Doc           Node `json:"doc"`
}

type Node struct {
	Type    string         `json:"type"`
	Attrs   map[string]any `json:"attrs,omitempty"`
	Text    string         `json:"text,omitempty"`
	Marks   []Mark         `json:"marks,omitempty"`
	Content []Node         `json:"content,omitempty"`
}

type Mark struct {
	Type  string         `json:"type"`
	Attrs map[string]any `json:"attrs,omitempty"`
}

type Schema struct {
	SchemaVersion int      `json:"schemaVersion"`
	Nodes         []string `json:"nodes"`
	Marks         []string `json:"marks"`
	MaxBytes      int      `json:"maxBytes"`
	MaxDepth      int      `json:"maxDepth"`
	MaxNodes      int      `json:"maxNodes"`
}

func Describe() *Schema {
	return &Schema{Version, slices.Sorted(maps.Keys(children)), slices.Clone(markTypes), MaxBytes, MaxDepth, MaxNodes}
}

var blocks = []string{"paragraph", "heading", "blockquote", "codeBlock", "horizontalRule", "bulletList", "orderedList", "taskList", "columns", "table", "media", "youtube"}
var inline = []string{"text", "hardBreak", "mention"}
var markTypes = []string{"bold", "code", "italic", "link", "strike", "underline"}

var children = map[string][]string{
	"doc": blocks, "blockquote": blocks, "paragraph": inline, "heading": inline,
	"codeBlock": {"text"}, "bulletList": {"listItem"}, "orderedList": {"listItem"},
	"taskList": {"taskItem"}, "taskItem": blocks, "listItem": blocks,
	"columns": {"column"}, "column": blocks, "table": {"tableRow"},
	"tableRow": {"tableCell", "tableHeader"}, "tableCell": blocks, "tableHeader": blocks,
	"media": nil, "youtube": nil,
	"text": nil, "mention": nil, "horizontalRule": nil, "hardBreak": nil,
}

// Parse accepts the shared JSON decoder's value. Every object is checked
// against a node-specific allowlist, including names with different casing.
func Parse(value any) (Document, error) {
	object, ok := value.(map[string]any)
	if !ok || len(object) != 2 || !integer(object["schemaVersion"], Version, Version) {
		return Document{}, ErrInvalid
	}
	count := 0
	root, err := parseNode(object["doc"], 1, &count)
	if err != nil || root.Type != "doc" {
		return Document{}, ErrInvalid
	}
	doc := Document{Version, root}
	data, err := json.Marshal(doc)
	if err != nil || len(data) > MaxBytes {
		return Document{}, ErrInvalid
	}
	return doc, nil
}

func parseNode(value any, depth int, count *int) (Node, error) {
	*count++
	obj, ok := value.(map[string]any)
	if !ok || depth > MaxDepth || *count > MaxNodes {
		return Node{}, ErrInvalid
	}
	kind, _ := obj["type"].(string)
	allowed, known := children[kind]
	if !known {
		return Node{}, ErrInvalid
	}
	attrs, ok := attributes(kind, obj)
	if !ok {
		return Node{}, ErrInvalid
	}
	node := Node{Type: kind, Attrs: attrs}
	for key, raw := range obj {
		switch key {
		case "type", "attrs":
		case "text":
			node.Text, ok = raw.(string)
			if kind != "text" || !ok || !validText(node.Text) {
				return Node{}, ErrInvalid
			}
		case "marks":
			marks, ok := raw.([]any)
			if kind != "text" || !ok || len(marks) > len(markTypes) {
				return Node{}, ErrInvalid
			}
			seen := map[string]bool{}
			for _, item := range marks {
				m, ok := item.(map[string]any)
				name, _ := m["type"].(string)
				if !ok || !keys(m, "type", "attrs") || !slices.Contains(markTypes, name) || seen[name] || name == "code" && len(marks) != 1 {
					return Node{}, ErrInvalid
				}
				attrs, ok := attributes(name, m)
				if !ok {
					return Node{}, ErrInvalid
				}
				seen[name] = true
				node.Marks = append(node.Marks, Mark{name, attrs})
			}
		case "content":
			content, ok := raw.([]any)
			if !ok || allowed == nil || len(content) > MaxNodes-*count {
				return Node{}, ErrInvalid
			}
			for _, item := range content {
				child, err := parseNode(item, depth+1, count)
				if err != nil || !slices.Contains(allowed, child.Type) || kind == "codeBlock" && len(child.Marks) > 0 {
					return Node{}, ErrInvalid
				}
				node.Content = append(node.Content, child)
			}
		default:
			return Node{}, ErrInvalid
		}
	}
	switch kind {
	case "columns":
		if len(node.Content) < 2 || len(node.Content) > 4 {
			return Node{}, ErrInvalid
		}
	case "table":
		if len(node.Content) == 0 {
			return Node{}, ErrInvalid
		}
		for _, row := range node.Content {
			if len(row.Content) != len(node.Content[0].Content) {
				return Node{}, ErrInvalid
			}
		}
	case "doc", "blockquote", "orderedList", "bulletList", "taskList", "column", "tableRow", "tableCell", "tableHeader":
		if len(node.Content) == 0 {
			return Node{}, ErrInvalid
		}
	case "listItem", "taskItem":
		if len(node.Content) == 0 || node.Content[0].Type != "paragraph" {
			return Node{}, ErrInvalid
		}
	case "text":
		if node.Text == "" {
			return Node{}, ErrInvalid
		}
	}
	return node, nil
}

func validText(s string) bool { return utf8.ValidString(s) && !strings.ContainsRune(s, 0) }
func keys(m map[string]any, allowed ...string) bool {
	for key := range m {
		if !slices.Contains(allowed, key) {
			return false
		}
	}
	return true
}

// Accepted numeric attributes are nonnegative and small. A negative
// sentinel rejects strings, fractional numbers and exponent notation.
func attributeInt(value any) int {
	switch v := value.(type) {
	case int:
		return v
	case int64:
		if int64(int(v)) == v {
			return int(v)
		}
	case float64:
		if v == float64(int(v)) {
			return int(v)
		}
	case json.Number:
		if n, err := strconv.Atoi(v.String()); err == nil {
			return n
		}
	}
	return -1
}

func integer(value any, low, high int) bool {
	n := attributeInt(value)
	return low <= n && n <= high
}

func optionalText(value any, limit int) bool {
	if value == nil {
		return true
	}
	s, ok := value.(string)
	return ok && validText(s) && utf8.RuneCountInString(s) <= limit
}

var videoID = regexp.MustCompile(`^[a-zA-Z0-9_-]{11}$`)
var language = regexp.MustCompile(`^[A-Za-z0-9_+#.-]{1,64}$`)
var recordLink = regexp.MustCompile(`^/records/[A-Z][A-Za-z0-9]{0,62}/([0-9a-f-]{36})$`)

func safeLink(href string) bool {
	if len(href) > 4096 || !validText(href) || strings.ContainsAny(href, "\\<>") || strings.IndexFunc(href, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) != -1 {
		return false
	}
	if match := recordLink.FindStringSubmatch(href); match != nil {
		return identity.Valid(match[1])
	}
	u, err := url.Parse(href)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil
}

func attributes(kind string, obj map[string]any) (map[string]any, bool) {
	raw, exists := obj["attrs"]
	attrs, ok := raw.(map[string]any)
	if exists && !ok {
		return nil, false
	}
	switch kind {
	case "media":
		media, _ := attrs["kind"].(string)
		src, _ := attrs["src"].(string)
		file, _ := attrs["fileId"].(string)
		ok = keys(attrs, "kind", "src", "fileId") && (media == "image" || media == "audio" || media == "video") &&
			((attrs["src"] == nil && identity.Valid(file)) || (attrs["fileId"] == nil && strings.HasPrefix(src, "https://") && safeLink(src)))
	case "youtube":
		id, _ := attrs["videoId"].(string)
		ok = keys(attrs, "videoId") && videoID.MatchString(id)
	case "tableCell", "tableHeader":
		ok = keys(attrs, "colspan", "rowspan", "colwidth", "align") && attrs["colwidth"] == nil && attrs["align"] == nil
		for _, key := range []string{"colspan", "rowspan"} {
			if v, present := attrs[key]; present && !integer(v, 1, 1) {
				return nil, false
			}
		}
	case "heading":
		ok = keys(attrs, "level") && integer(attrs["level"], 1, 6)
	case "taskItem":
		_, checked := attrs["checked"].(bool)
		ok = keys(attrs, "checked") && checked
	case "orderedList":
		_, hasStart := attrs["start"]
		style := attrs["type"]
		ok = keys(attrs, "start", "type") && (!hasStart || integer(attrs["start"], 0, 10000)) && (style == nil || style == "1" || style == "A" || style == "a" || style == "i" || style == "I")
	case "codeBlock":
		lang, _ := attrs["language"].(string)
		ok = keys(attrs, "language") && (attrs["language"] == nil || language.MatchString(lang))
	case "mention":
		id, _ := attrs["id"].(string)
		ok = keys(attrs, "id", "label", "mentionSuggestionChar") && identity.Valid(id) && optionalText(attrs["label"], 256) && optionalText(attrs["mentionSuggestionChar"], 1)
	case "link":
		href, _ := attrs["href"].(string)
		target, rel := attrs["target"], attrs["rel"]
		ok = keys(attrs, "href", "title", "target", "rel", "class") && safeLink(href) && optionalText(attrs["title"], 1000) && attrs["class"] == nil && (target == nil || target == "_blank" || target == "_self") && (rel == nil || rel == "noopener noreferrer" || rel == "noopener noreferrer nofollow")
	default:
		ok = len(attrs) == 0
	}
	return maps.Clone(attrs), ok
}

// FileIDs returns claims in document order. Copies within one field share
// the receipt until its last occurrence disappears.
func (d Document) FileIDs() []string {
	var ids []string
	seen := map[string]bool{}
	var visit func(Node)
	visit = func(n Node) {
		if id, ok := n.Attrs["fileId"].(string); n.Type == "media" && ok && !seen[id] {
			ids = append(ids, id)
			seen[id] = true
		}
		for _, child := range n.Content {
			visit(child)
		}
	}
	visit(d.Doc)
	return ids
}
