package document

import (
	"fmt"
	"strings"
)

// Escape formatting and HTML delimiters even for text produced by a legacy
// importer. Fences are always longer than the longest backtick run.
func escapeText(s string) string {
	var b strings.Builder
	for _, r := range s {
		if strings.ContainsRune("\\`*_{}[]<>()#+-.!|~&>", r) {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func fence(s string, minimum int) string {
	width := minimum
	run := 0
	for _, r := range s {
		if r == '`' {
			run++
			width = max(width, run+1)
		} else {
			run = 0
		}
	}
	return strings.Repeat("`", width)
}

func renderInline(n Node) string {
	switch n.Type {
	case "hardBreak":
		return "\\\n"
	case "mention":
		return escapeText(mention(n))
	}
	s := escapeText(n.Text)
	for _, mark := range n.Marks {
		switch mark.Type {
		case "bold":
			s = "**" + s + "**"
		case "italic":
			s = "*" + s + "*"
		case "strike":
			s = "~~" + s + "~~"
		case "code":
			wrap := fence(n.Text, 1)
			s = n.Text
			if strings.HasPrefix(s, "`") || strings.HasSuffix(s, "`") || strings.HasPrefix(s, " ") && strings.HasSuffix(s, " ") {
				s = " " + s + " "
			}
			s = wrap + s + wrap
		case "link":
			href := strings.ReplaceAll(mark.Attrs["href"].(string), "&", "&amp;")
			suffix := ""
			if title, ok := mark.Attrs["title"].(string); ok {
				suffix = " \"" + strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "&", "&amp;", "\n", " ", "\r", " ").Replace(title) + "\""
			}
			s = "[" + s + "](<" + href + ">" + suffix + ")"
		}
	}
	return s
}

func renderBlock(n Node) string {
	switch n.Type {
	case "paragraph", "heading":
		var out strings.Builder
		if n.Type == "heading" {
			out.WriteString(strings.Repeat("#", attributeInt(n.Attrs["level"])) + " ")
		}
		for _, part := range n.Content {
			out.WriteString(renderInline(part))
		}
		return out.String()
	case "horizontalRule":
		return "---"
	case "codeBlock":
		var b strings.Builder
		for _, part := range n.Content {
			b.WriteString(part.Text)
		}
		s := b.String()
		wrap := fence(s, 3)
		lang, _ := n.Attrs["language"].(string)
		return wrap + lang + "\n" + s + "\n" + wrap
	case "orderedList", "bulletList", "taskList":
		var lines []string
		start := 1
		if value := n.Attrs["start"]; value != nil {
			start = attributeInt(value)
		}
		for i, item := range n.Content {
			marker := "- "
			if n.Type == "orderedList" {
				marker = fmt.Sprintf("%d. ", start+i)
			}
			indent := strings.Repeat(" ", len(marker))
			if n.Type == "taskList" {
				if item.Attrs["checked"] == true {
					marker += "[x] "
				} else {
					marker += "[ ] "
				}
			}
			lines = append(lines, marker+strings.ReplaceAll(renderBlock(item), "\n", "\n"+indent))
		}
		return strings.Join(lines, "\n")
	}
	parts := make([]string, 0, len(n.Content))
	for _, child := range n.Content {
		parts = append(parts, renderBlock(child))
	}
	body := strings.Join(parts, "\n\n")
	if n.Type == "blockquote" {
		return "> " + strings.ReplaceAll(body, "\n", "\n> ")
	}
	return body
}
