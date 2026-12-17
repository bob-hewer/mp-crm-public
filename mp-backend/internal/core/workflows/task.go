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
	text := func(source string, limit int) (string, error) {
		var out strings.Builder
		for {
			before, rest, found := strings.Cut(source, "{{")
			if strings.Contains(before, "}}") {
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
			if out.Len() > 4*limit {
				break
			}
			source = after
		}
		result := out.String()
		if utf8.RuneCountInString(result) > limit {
			result = string([]rune(result)[:limit-1]) + "…"
		}
		return result, nil
	}
	var err error
	task.Template = false
	task.Title, err = text(task.Title, 256)
	if err != nil {
		return Task{}, err
	}
	task.Description, err = text(task.Description, 4096)
	return task, err
}
