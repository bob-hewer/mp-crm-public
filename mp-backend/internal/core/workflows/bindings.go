package workflows

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Frame contains only typed, explicitly bound outputs. It is persisted between
// steps and never returned as part of the public run history.
type Frame map[string]expressions.Value

func (f Frame) Kind(path string) (string, error) {
	v, ok := f[path]
	if !ok {
		return "", records.ErrInvalid
	}
	return v.Kind, nil
}

func (f Frame) Put(key, kind string, v any) { f[key] = expressions.Value{Kind: kind, Data: v} }

func (b Binding) empty() bool { return b.Ref == "" && b.Expression == "" && len(b.Literal) == 0 }

func validKind(k string) bool {
	switch strings.TrimSuffix(k, "[]") {
	case "integer", "boolean", "text", "decimal", "uuid", "datetime", "date", "json":
		return true
	}
	return false
}

func normalize(kind string, v any) (any, bool) {
	if item, ok := strings.CutSuffix(kind, "[]"); ok {
		a, ok := v.([]any)
		if !ok || len(a) > MaxIterations {
			return nil, false
		}
		out := make([]any, len(a))
		for i, x := range a {
			value, ok := records.QueryScalar(item, x)
			if !ok || x == nil {
				return nil, false
			}
			out[i] = value
		}
		return out, true
	}
	return records.QueryScalar(kind, v)
}

func (params Parameters) Bind(f Frame, prefix string, values map[string]any) error {
	for key := range values {
		if _, ok := params[key]; !ok {
			return &Issue{Input: key}
		}
	}
	for key, p := range params {
		v, ok := normalize(p.Kind, values[key])
		if values[key] == nil && !p.Required {
			v, ok = nil, true
		}
		if !ok || v == nil && p.Required {
			return &Issue{Input: key}
		}
		f.Put(prefix+"."+key, p.Kind, v)
	}
	return nil
}

func (b Binding) resolve(f Frame, kind string, check bool) (expressions.Value, error) {
	invalid := expressions.Value{}
	var result expressions.Value
	switch {
	case b.Ref != "" && b.Expression == "" && b.Literal == nil:
		var ok bool
		result, ok = f[b.Ref]
		if !ok {
			return invalid, records.ErrInvalid
		}
	case b.Expression != "" && b.Ref == "" && b.Literal == nil:
		program, err := formula.Compile(b.Expression, f.Kind)
		if err != nil {
			return invalid, records.ErrInvalid
		}
		result.Kind = program.Result
		if !check {
			result, err = expressions.EvaluateProgram(program, f)
			if err != nil {
				return invalid, err
			}
		}
	case b.Literal != nil && b.Ref == "" && b.Expression == "":
		v, err := jsonutil.ParseValue(b.Literal)
		if err != nil {
			return invalid, records.ErrInvalid
		}
		if kind == "" {
			switch v.(type) {
			case string:
				kind = "text"
			case bool:
				kind = "boolean"
			case json.Number:
				kind = "decimal"
			default:
				kind = "json"
			}
		}
		value, ok := normalize(kind, v)
		if !ok {
			return invalid, records.ErrInvalid
		}
		result = expressions.Value{Kind: kind, Data: value}
	default:
		return invalid, records.ErrInvalid
	}
	if kind != "" && kind != "json" && result.Kind != kind {
		return invalid, records.ErrInvalid
	}
	return result, nil
}

func (b Binding) Value(f Frame, kind string) (any, error) {
	v, err := b.resolve(f, kind, false)
	return v.Data, err
}

func (in Bindings) Values(f Frame, kinds map[string]string) (map[string]any, error) {
	out := map[string]any{}
	for key, b := range in {
		value, err := b.Value(f, kinds[key])
		if err != nil {
			return nil, err
		}
		out[key] = value
	}
	return out, nil
}
