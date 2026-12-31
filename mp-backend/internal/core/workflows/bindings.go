package workflows

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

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
	if !ok || v.Inaccessible {
		return "", records.ErrInvalid
	}
	return v.Kind, nil
}

func (f Frame) Put(key, kind string, v any) { f[key] = expressions.Value{Kind: kind, Data: v} }

// Iteration returns nil after the last item. A nested loop shadows the
// outer item but cannot write into the enclosing frame.
func (n Node) Iteration(f Frame, index int) (Frame, error) {
	return n.iteration(f, index, false)
}

func (n Node) iteration(f Frame, index int, check bool) (Frame, error) {
	items, err := n.Items.resolve(f, "", check)
	if err != nil || n.Limit < 1 || index < 0 {
		return nil, records.ErrInvalid
	}
	kind, typed := strings.CutSuffix(items.Kind, "[]")
	list, ok := items.Data.([]any)
	if !typed && ok && n.Items.Literal != nil {
		kind = literalItemKind(list)
	} else if !typed || !check && !ok {
		return nil, records.ErrInvalid
	}
	if len(list) > n.Limit {
		return nil, records.ErrInvalid
	}
	var item any
	if !check {
		if index >= len(list) {
			return nil, nil
		}
		item = list[index]
	}
	local := maps.Clone(f)
	for key := range local {
		if strings.HasPrefix(key, "loop.") {
			delete(local, key)
		}
	}
	local.Put("loop.item", kind, item)
	local.Put("loop.index", "integer", int64(index))
	if err := local.putLoopFields(n.Items, item); err != nil {
		return nil, err
	}
	return local, nil
}

func literalItemKind(items []any) string {
	kind := ""
	for _, item := range items {
		var current string
		switch v := item.(type) {
		case string:
			current = "text"
		case bool:
			current = "boolean"
		case json.Number:
			if _, ok := records.QueryScalar("integer", v); ok {
				current = "integer"
			} else {
				current = "decimal"
			}
		default:
			return "json"
		}
		if kind != "" && kind != current {
			return "json"
		}
		kind = current
	}
	if kind == "" {
		return "json"
	}
	return kind
}

func (b Binding) empty() bool {
	return b.Draft == nil && b.Ref == "" && b.Expression == "" && len(b.Literal) == 0
}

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

// BindInput evaluates browser launch expressions against the authorized
// context only. Sibling parameters are not in scope and input order cannot
// affect the result. Computed and literal values share all constraints.
func (params Parameters) BindInput(f Frame, in Input) error {
	return params.bind(f, "input", in.Values, in.InputBindings, inputIssues{})
}

func (params Parameters) Bind(f Frame, prefix string, values map[string]any) error {
	return params.bind(f, prefix, values, nil, inputIssues{})
}

// BindAnswer counts approval constraints and form errors against the same
// diagnostic limit. No answer enters the frame unless every check passes.
func (r *Run) BindAnswer(f Frame, prefix string, values map[string]any) error {
	issues := inputIssues{node: r.Node}
	if r.Approval {
		const maxComment = 4000
		if comment, ok := values["comment"].(string); ok && utf8.RuneCountInString(comment) > maxComment {
			issues.add(Issue{Input: "comment", Code: "max_length", Params: map[string]any{"maxLength": maxComment}})
		}
		// The standard required/type checks describe absent or non-boolean answers.
		if approved, ok := values["approved"].(bool); ok && (r.Task.Decision == "approve" && !approved || r.Task.Decision == "reject" && approved) {
			issues.add(Issue{Input: "approved", Code: "invalid_choice"})
		}
	}
	return r.Form.bind(f, prefix, values, nil, issues)
}

type inputIssues struct {
	node    string
	reasons []error
}

func (issues *inputIssues) add(issue Issue) {
	const limit = 100
	if len(issues.reasons) >= limit {
		issues.reasons[0].(*Issue).Additional++
		return
	}
	issue.Node = issues.node
	issues.reasons = append(issues.reasons, &issue)
}

func (params Parameters) bind(f Frame, prefix string, values map[string]any, bindings map[string]Binding, issues inputIssues) error {
	// Unknown keys come from the caller and must not reach logs or history.
	unknown := func(key string) bool { _, known := params[key]; return !known }
	if slices.ContainsFunc(slices.Collect(maps.Keys(values)), unknown) || slices.ContainsFunc(slices.Collect(maps.Keys(bindings)), unknown) {
		issues.add(Issue{Input: "parameters", Code: "unknown_property"})
	}
	// Run every independent check against the original context. Never leave
	// partial results in the frame when any sibling fails.
	pending := Frame{}
	params.declare(pending, prefix)
	for _, key := range slices.Sorted(maps.Keys(params)) {
		p := params[key]
		value, present := values[key]
		address := Issue{Input: key, Label: p.Label}
		if binding, bound := bindings[key]; bound {
			if present || binding.Expression == "" {
				address.Code = "invalid_binding"
				issues.add(address)
				continue
			}
			var err error
			value, err = binding.Value(f, p.Kind)
			if err != nil {
				address.Code = "invalid_binding"
				issues.add(address)
				continue
			}
		}
		pending.Put(prefix+"."+key, p.Kind, p.checked(value, address, &issues))
	}
	if len(issues.reasons) > 0 {
		return errors.Join(issues.reasons...)
	}
	maps.Copy(f, pending)
	return nil
}

func (b Binding) resolve(f Frame, kind string, check bool) (expressions.Value, error) {
	invalid := expressions.Value{}
	if b.Draft != nil {
		return invalid, records.ErrInvalid
	}
	var result expressions.Value
	switch {
	case b.Ref != "" && b.Expression == "" && b.Literal == nil:
		var ok bool
		result, ok = f[b.Ref]
		if !ok || result.Inaccessible {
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

// BindResult retains the inferred type for a version-pinned caller.
func (b Binding) BindResult(f Frame, kind string) error {
	if b.empty() {
		return nil
	}
	value, err := b.resolve(f, kind, false)
	if err != nil {
		return err
	}
	f["result"] = value
	return nil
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
