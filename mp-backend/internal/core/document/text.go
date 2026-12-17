package document

import "strings"

// FromPlainText preserves literal text, including blank lines. Only line
// endings are normalized. In particular old task titles, URLs and punctuation
// cannot introduce formatting or mentions when a description is upgraded.
func FromPlainText(text string) (Document, error) {
	if len(text) > MaxBytes {
		return Document{}, ErrInvalid
	}
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	var paragraphs []any
	for line := range strings.SplitSeq(text, "\n") {
		if len(paragraphs) >= MaxNodes-1 {
			return Document{}, ErrInvalid
		}
		p := map[string]any{"type": "paragraph"}
		if line != "" {
			p["content"] = []any{map[string]any{"type": "text", "text": line}}
		}
		paragraphs = append(paragraphs, p)
	}
	return Parse(map[string]any{
		"schemaVersion": Version,
		"doc":           map[string]any{"type": "doc", "content": paragraphs},
	})
}

func mention(n Node) string {
	prefix, _ := n.Attrs["mentionSuggestionChar"].(string)
	label, _ := n.Attrs["label"].(string)
	return nonempty(prefix, "@") + nonempty(label, n.Attrs["id"].(string))
}

func nonempty(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}

// Text returns plain, unescaped text. Rendering clients must use a text
// sink. Neither mention lookup nor link resolution takes place here.
func (d Document) Text() string {
	var text strings.Builder
	var appendNode func(Node)
	appendNode = func(n Node) {
		switch n.Type {
		case "text":
			text.WriteString(n.Text)
		case "mention":
			text.WriteString(mention(n))
		case "hardBreak":
			text.WriteByte('\n')
		default:
			for i, child := range n.Content {
				if i > 0 && n.Type != "paragraph" && n.Type != "heading" && n.Type != "codeBlock" {
					text.WriteByte('\n')
				}
				appendNode(child)
			}
		}
	}
	appendNode(d.Doc)
	return text.String()
}
func (d Document) Preview() string {
	runes := []rune(strings.Join(strings.Fields(d.Text()), " "))
	if len(runes) > PreviewRunes {
		return string(runes[:PreviewRunes-1]) + "…"
	}
	return string(runes)
}
