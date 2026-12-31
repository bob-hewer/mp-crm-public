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

func (p Parameter) checked(value any, address Issue, issues *inputIssues) any {
	reject := func(code string) any {
		address.Code = code
		issues.add(address)
		return nil
	}
	if value == nil {
		if p.Required {
			return reject("required")
		}
		return nil
	}
	item, list := strings.CutSuffix(p.Kind, "[]")
	if !list {
		v, ok := records.QueryScalar(p.Kind, value)
		if !ok {
			return reject("invalid_" + p.Kind)
		}
		if len(p.Options) > 0 && !slices.Contains(p.Options, v.(string)) {
			return reject("invalid_choice")
		}
		if p.Component == "" {
			return v
		}
		if p.Required && records.MissingRequiredInput(p.Component, v) {
			return reject("required")
		}
		result, ok := p.normalizeComponent(v)
		if ok {
			return result
		}
		switch p.Component {
		case "currency":
			return reject("invalid_money")
		case "duration":
			return reject("duration_range")
		case "short_text", "long_text":
			return reject("invalid_text")
		default:
			return reject("invalid_" + p.Component)
		}
	}
	items, ok := value.([]any)
	if !ok {
		return reject("expected_array")
	}
	if len(items) > MaxIterations {
		address.Params = map[string]any{"maxItems": MaxIterations}
		return reject("max_items")
	}
	if len(items) == 0 && p.Required && (p.Target != "" || p.Component != "" || len(p.Options) > 0 || len(p.Columns) > 0) {
		return reject("required")
	}
	result := make([]any, len(items))
	columns := slices.Sorted(maps.Keys(p.Columns))
	for i, raw := range items {
		row := address
		if row.Row == 0 {
			row.Row = i + 1
		}
		v, ok := records.QueryScalar(item, raw)
		if !ok || raw == nil {
			row.Code = "invalid_" + item
			issues.add(row)
			continue
		}
		if len(columns) > 0 {
			cells, ok := v.(map[string]any)
			if !ok {
				row.Code = "invalid_row"
				issues.add(row)
				continue
			}
			for key := range cells {
				if _, known := p.Columns[key]; !known {
					row.Code = "unknown_property"
					issues.add(row)
					break
				}
			}
			for _, key := range columns {
				col := p.Columns[key]
				cell := row
				cell.Column = key
				cell.Label = strings.Trim(strings.Join([]string{address.Label, col.Label}, " · "), " ·")
				cells[key] = col.checked(cells[key], cell, issues)
			}
		} else if len(p.Options) > 0 && !slices.Contains(p.Options, v.(string)) {
			row.Code = "invalid_choice"
			issues.add(row)
		} else if p.Component != "" {
			v, ok = records.NormalizeFieldAtom(p.Component, item, v)
			if !ok {
				row.Code = "invalid_" + strings.TrimPrefix(p.Component, "multi_")
				if p.Component == "string_array" {
					row.Code = "invalid_text"
				}
				issues.add(row)
			}
		}
		result[i] = v
	}
	return result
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
	return records.NormalizeFieldAtom(p.Component, p.Kind, v)
}
