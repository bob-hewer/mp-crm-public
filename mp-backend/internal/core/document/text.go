package document

import "strings"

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
