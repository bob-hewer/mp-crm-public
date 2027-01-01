package workflows

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/records"
)

// Render keeps the authored bindings out of the assignment projection.
// Only typed scalar values and checked workflow formulas can enter text.
func (task Task) Render(f Frame, visible func(string) bool) (Task, error) {
	extended := task.Fields != nil
	task.Fields = nil
	if !task.Template {
		return task, nil
	}
	task.Template = false
	// Pinned versions authored before task.fields only interpolated double
	// braces in the title and action text. Button captions were literals.
	if !extended {
		var err error
		task.Title, err = f.renderText(task.Title, visible, 256)
		if err != nil {
			return Task{}, err
		}
		task.Description, err = f.renderText(task.Description, visible, 4096)
		return task, err
	}
	for field, limit := range map[*string]int{&task.Title: 256, &task.Description: 4096, &task.Approve: 120, &task.Reject: 120} {
		value, err := f.taskText(*field, visible, limit)
		if err != nil {
			return Task{}, err
		}
		*field = value
	}
	return task, nil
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
