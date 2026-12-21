package workflows

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/records"
)

// Render validates the exact same placeholders as publication. Substituted
// text is never interpreted again. No expressions or object traversal are
// allowed, only scalar bindings in the authorized frame.
func (task Task) Render(f Frame, visible func(string) bool) (Task, error) {
	if !task.Template {
		return task, nil
	}
	var err error
	task.Template = false
	task.Title, err = f.renderText(task.Title, visible, 256)
	if err != nil {
		return Task{}, err
	}
	task.Description, err = f.renderText(task.Description, visible, 4096)
	return task, err
}

// For raw requests, adjacent closing braces are ordinary JSON and the body
// must either fit in full or fail. Task captions can be abbreviated.
func (f Frame) renderText(source string, visible func(string) bool, captionLimit int) (string, error) {
	var out strings.Builder
	for {
		before, rest, found := strings.Cut(source, "{{")
		if captionLimit > 0 && strings.Contains(before, "}}") {
			return "", records.ErrInvalid
		}
		out.WriteString(before)
		if !found {
			break
		}
		token, after, closed := strings.Cut(rest, "}}")
		key := strings.TrimSpace(token)
		kind, err := f.Kind(key)
		if !closed || err != nil || kind == "json" || strings.HasSuffix(kind, "[]") {
			return "", records.ErrInvalid
		}
		if visible != nil && !visible(key) {
			out.WriteRune('…')
		} else if value := f[key].Data; value != nil {
			fmt.Fprint(&out, value)
		}
		// A user value can exceed the caption size. Bound the rendered
		// text independently of the team's authored template.
		if captionLimit == 0 && out.Len() > MaxRequestBytes {
			return "", records.ErrInvalid
		}
		if captionLimit > 0 && out.Len() > 4*captionLimit {
			break
		}
		source = after
	}
	result := out.String()
	if captionLimit == 0 && len(result) > MaxRequestBytes {
		return "", records.ErrInvalid
	}
	if captionLimit > 0 && utf8.RuneCountInString(result) > captionLimit {
		result = string([]rune(result)[:captionLimit-1]) + "…"
	}
	return result, nil
}
