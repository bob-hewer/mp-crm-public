package workflows

import (
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Components refine an existing binding kind. References, choices and row
// editors are described by target, options and columns respectively.
var componentKinds = map[string]string{
	"short_text": "text", "long_text": "text", "email": "text", "phone": "text", "url": "text",
	"string_array": "text[]", "multi_email": "text[]", "multi_phone": "text[]", "multi_url": "text[]",
	"duration": "integer", "currency": "json", "rich_text": "json",
}

func ParameterComponents() []string { return slices.Sorted(maps.Keys(componentKinds)) }

func (p Parameter) Equal(other Parameter) bool {
	return p.Kind == other.Kind && p.Component == other.Component && p.Label == other.Label && p.Required == other.Required &&
		p.Target == other.Target && slices.Equal(p.Options, other.Options) &&
		maps.EqualFunc(p.Columns, other.Columns, Parameter.Equal)
}

func validParams(params Parameters) bool {
	if len(params) > 128 {
		return false
	}
	for key, p := range params {
		if !ValidName(key) || !validKind(p.Kind) || utf8.RuneCountInString(p.Label) > 120 {
			return false
		}
		if p.Component != "" && (componentKinds[p.Component] != p.Kind || len(p.Options) > 0) {
			return false
		}
		if p.Target != "" && (p.Kind != "uuid" && p.Kind != "uuid[]" || !metadata.ValidObjectKey(p.Target)) {
			return false
		}
		if len(p.Options) > 0 {
			if p.Kind != "text" && p.Kind != "text[]" || len(p.Options) > 100 {
				return false
			}
			for i, choice := range p.Options {
				if strings.TrimSpace(choice) == "" || utf8.RuneCountInString(choice) > 200 || slices.Contains(p.Options[:i], choice) {
					return false
				}
			}
		}
		if len(p.Columns) > 0 {
			if p.Kind != "json[]" || len(p.Columns) > 4 {
				return false
			}
			for _, column := range p.Columns {
				if len(column.Columns) > 0 {
					return false
				}
			}
			if !validParams(p.Columns) {
				return false
			}
		}
	}
	return true
}

func (params Parameters) validTargets(c *metadata.Catalog) bool {
	for _, p := range params {
		if p.Target != "" && !c.ObjectUse(p.Target).Visible || !p.Columns.validTargets(c) {
			return false
		}
	}
	return true
}

func (params Parameters) DeclareInputs(f Frame) {
	params.declare(f, "input")
}

func (params Parameters) declare(f Frame, prefix string) {
	for key, p := range params {
		path := prefix + "." + key
		f.Put(path, p.Kind, nil)
		// The collection schema is used only when an iteration binds one row.
		for column, spec := range p.Columns {
			f[path+"[]."+column] = expressions.Value{Kind: spec.Kind, Inaccessible: true}
		}
	}
}

func (p Parameter) normalize(value any) (any, bool) {
	if value == nil {
		return nil, !p.Required
	}
	v, ok := normalize(p.Kind, value)
	if !ok {
		return nil, false
	}
	if p.Component != "" {
		return p.normalizeComponent(v)
	}
	if p.Target != "" && p.Kind == "uuid[]" && p.Required && len(v.([]any)) == 0 {
		return nil, false
	}
	if len(p.Options) > 0 {
		items, list := v.([]any)
		if !list {
			items = []any{v}
		}
		if p.Required && len(items) == 0 {
			return nil, false
		}
		for _, item := range items {
			s, _ := item.(string)
			if !slices.Contains(p.Options, s) {
				return nil, false
			}
		}
	}
	if len(p.Columns) > 0 {
		rows, ok := v.([]any)
		if !ok || p.Required && len(rows) == 0 {
			return nil, false
		}
		for _, item := range rows {
			row, ok := item.(map[string]any)
			if !ok {
				return nil, false
			}
			for name := range row {
				if _, ok := p.Columns[name]; !ok {
					return nil, false
				}
			}
			for name, col := range p.Columns {
				cell, ok := col.normalize(row[name])
				if !ok {
					return nil, false
				}
				row[name] = cell
			}
		}
	}
	return v, true
}

func (p Parameter) normalizeComponent(v any) (any, bool) {
	switch p.Component {
	case "rich_text":
		doc, err := document.Parse(v)
		return v, err == nil && (!p.Required || strings.TrimSpace(doc.Text()) != "")
	case "currency":
		money, ok := v.(map[string]any)
		if !ok || len(money) != 2 {
			return nil, false
		}
		amount, _ := money["value"].(string)
		code, _ := money["currency"].(string)
		return money, fieldtypes.ValidDecimal(amount) && fieldtypes.ValidCurrency(code)
	}
	if p.Required && records.MissingRequiredInput(p.Component, v) {
		return nil, false
	}
	if items, list := v.([]any); list {
		for i, item := range items {
			normalized, ok := records.NormalizeFieldAtom(p.Component, "text", item)
			if !ok {
				return nil, false
			}
			items[i] = normalized
		}
		return items, true
	}
	return records.NormalizeFieldAtom(p.Component, p.Kind, v)
}
