package workflows

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
)

// Keep legacy double braces for published versions. Match each interpolation
// in the original text once, so inserted user input is never reinterpreted.
var taskToken = regexp.MustCompile(`\{\{\s*(` + formula.PathToken + `)\s*\}\}|\{` + formula.PathToken + `\}|\{\{[A-Za-z_][A-Za-z_0-9]*\((?:[^{}]|\{[^{}]*\})*\)\}\}`)

func (f Frame) taskText(source string, visible func(string) bool, limit int) (string, error) {
	var out strings.Builder
	rest := source
	for {
		pos := taskToken.FindStringSubmatchIndex(rest)
		before := rest
		if pos != nil {
			before = rest[:pos[0]]
		}
		if strings.Contains(before, "{{") || strings.Contains(before, "}}") {
			return "", records.ErrInvalid
		}
		out.WriteString(before)
		if pos == nil {
			break
		}
		token := rest[pos[0]:pos[1]]
		if pos[2] >= 0 {
			token = "{" + rest[pos[2]:pos[3]] + "}"
		}
		rest = rest[pos[1]:]
		program, err := formula.Compile(token, f.Kind)
		if err != nil || program.Result == "json" || strings.HasSuffix(program.Result, "[]") {
			return "", records.ErrInvalid
		}
		allowed := true
		if visible != nil {
			for _, path := range program.Dependencies {
				if !visible(path) {
					allowed = false
					break
				}
			}
		}
		if !allowed {
			out.WriteRune('…')
		} else if visible != nil || program.Root.Op == "field" {
			value, err := expressions.EvaluateProgram(program, f)
			if err != nil {
				return "", records.ErrInvalid
			}
			if value.Data != nil {
				fmt.Fprint(&out, value.Data)
			}
		}
		if out.Len() > MaxBytes {
			return "", records.ErrInvalid
		}
	}
	result := out.String()
	if utf8.RuneCountInString(result) > limit {
		return string([]rune(result)[:limit-1]) + "…", nil
	}
	return result, nil
}

var assignmentFields = map[string]string{
	"description": "json", "listId": "uuid", "taskTypeId": "uuid", "priority": "text", "tags": "text[]",
	"start": "datetime", "end": "datetime", "deadline": "datetime", "allDay": "boolean", "duration": "integer",
	"reminderMinutes": "integer", "reminderOffsets": "text[]",
}

// TaskValues binds only the task form's inputs. It never exposes arbitrary
// record mutation keys, completion state, author or assignee overrides.
func (task Task) TaskValues(f Frame, visible func(string) bool) (map[string]any, error) {
	values := map[string]any{}
	if task.Fields == nil {
		return values, nil
	}
	for key, b := range *task.Fields {
		kind, ok := assignmentFields[key]
		if !ok {
			return nil, records.ErrInvalid
		}
		// Never evaluate a typed formula on behalf of a recipient who
		// cannot read its operands, including conditions and unused branches.
		if visible != nil {
			if b.Ref != "" && !visible(b.Ref) {
				return nil, records.ErrForbidden
			}
			if b.Expression != "" {
				program, err := formula.Compile(b.Expression, f.Kind)
				if err != nil {
					return nil, records.ErrInvalid
				}
				for _, path := range program.Dependencies {
					if !visible(path) {
						return nil, records.ErrForbidden
					}
				}
			}
		}
		result, err := b.resolve(f, kind, visible == nil)
		if err != nil {
			return nil, err
		}
		if key == "description" {
			if b.Literal == nil {
				return nil, records.ErrInvalid
			}
			if _, err := document.Parse(result.Data); err != nil {
				return nil, records.ErrInvalid
			}
			if task.Template {
				if err := f.renderDocument(result.Data, visible); err != nil {
					return nil, err
				}
			}
		}
		values[key] = result.Data
	}
	return values, nil
}

// Only replace text nodes. Attributes, links, code and media identifiers are
// never expression contexts. The record codec validates the resulting JSON.
func (f Frame) renderDocument(value any, visible func(string) bool) error {
	node, _ := value.(map[string]any)
	if doc, ok := node["doc"]; ok {
		return f.renderDocument(doc, visible)
	}
	if node["type"] == "codeBlock" {
		return nil
	}
	if text, ok := node["text"].(string); ok {
		rendered, err := f.taskText(text, visible, document.MaxBytes)
		if err != nil {
			return err
		}
		node["text"] = rendered
	}
	items, _ := node["content"].([]any)
	for _, child := range items {
		if err := f.renderDocument(child, visible); err != nil {
			return err
		}
	}
	return nil
}

// TaskDescription avoids evaluating unrelated bindings (such as NOW for
// the deadline) again when displaying the formatted description.
func (task Task) TaskDescription(f Frame, visible func(string) bool) (any, error) {
	if task.Fields == nil {
		return nil, nil
	}
	b, ok := (*task.Fields)["description"]
	if !ok {
		return nil, nil
	}
	task.Fields = &Bindings{"description": b}
	values, err := task.TaskValues(f, visible)
	return values["description"], err
}
