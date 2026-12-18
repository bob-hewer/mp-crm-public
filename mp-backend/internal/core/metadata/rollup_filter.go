package metadata

import (
	"encoding/json"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/utils/jsonutil"
)

// A rollup predicate reads fields relative to one member. Its dependency
// paths start at the owner so invalidation can follow the same links as the
// aggregate, even when the aggregate counts IDs and has no value projection.
type RollupFilter struct {
	Raw    json.RawMessage
	Object string
	Inputs []FieldPath
}

func (f *RollupFilter) clone() *RollupFilter {
	if f == nil {
		return nil
	}
	result := &RollupFilter{Raw: slices.Clone(f.Raw), Object: f.Object, Inputs: slices.Clone(f.Inputs)}
	for i, input := range f.Inputs {
		result.Inputs[i].Steps = slices.Clone(input.Steps)
		relative := *input.Projection
		relative.Steps = slices.Clone(relative.Steps)
		result.Inputs[i].Projection = &relative
	}
	return result
}

func (f *RollupFilter) input(c *Catalog, name, op string, bind func(string, string) (string, error)) (FieldPath, error) {
	// A terminal relation tests the identity of its active target. Only
	// allow this as the left operand, never as a scalar field substitution.
	if op == "has" || op == "isNull" {
		if field, target, ok := c.pathRelation(f.Object, name, true); ok && c.SingularLink(f.Object, field) {
			link, err := c.QueryLink(f.Object, name)
			return FieldPath{Object: f.Object, Attribute: link, Kind: "relation", Target: target}, err
		}
	}
	// A member can test one role of a JSON collection. The calculation
	// grammar itself only aggregates entire primitive lists.
	if !strings.Contains(name, ":") {
		path, err := c.QueryPath(f.Object, name, true)
		if err == nil && path.Target == "" && path.Attribute.Storage == "column" {
			return path, nil
		}
	}
	return c.resolveFieldPath(f.Object, name, false, bind)
}

// Discover references while the formula compiler can still detect cycles.
// The shared predicate compiler checks the operators and literal types in
// CompileRules before publication. Only field references and constants have
// deterministic dependencies in both the SQL and private draft graphs.
func (f *RollupFilter) bind(c *Catalog, members FieldPath, bind func(string, string) (string, error), size *int) error {
	if members.Target == "" || len(f.Raw) > formula.MaxBytes {
		return formula.ErrInvalid
	}
	f.Object = members.Target
	root, err := jsonutil.ParseObject(f.Raw)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	var visit func(map[string]any) error
	visit = func(node map[string]any) error {
		for key := range node {
			switch key {
			case "field", "op", "value", "args":
			default:
				return formula.ErrInvalid
			}
		}
		*size += 1
		if name, ok := node["field"].(string); ok {
			op, _ := node["op"].(string)
			input, err := f.input(c, name, op, bind)
			if err != nil {
				return err
			}
			use := c.AttributeUse(input.Object, input.Attribute.Key)
			hops := len(members.Steps) + 1 + len(input.Steps)
			if input.Kind == "relation" {
				hops++
			}
			if hops > formula.MaxHops || !use.Filterable || !use.Calculable {
				return formula.ErrInvalid
			}
			for _, step := range input.Steps {
				link := c.AttributeUse(step.Object, step.Link.Key)
				if !link.Filterable || !link.Calculable {
					return formula.ErrInvalid
				}
			}
			if input.Attribute.Storage == "derived" {
				dep := c.programs[relationKey{input.Object, input.Attribute.Field}]
				if !dep.Stored {
					*size += dep.expandedNodes
				}
			}
			if !seen[name] {
				seen[name] = true
				path := members
				path.Projection = &input
				f.Inputs = append(f.Inputs, path)
			}
		}
		if right, ok := node["value"].(map[string]any); ok {
			if err := visit(right); err != nil {
				return err
			}
		}
		args, _ := node["args"].([]any)
		for _, child := range args {
			arg, _ := child.(map[string]any)
			if err := visit(arg); err != nil {
				return err
			}
		}
		return nil
	}
	if err := visit(root); err != nil {
		return err
	}
	if len(f.Inputs) == 0 {
		return formula.ErrInvalid
	}
	return nil
}

// InputPaths includes predicate dependencies in addition to the actual
// operands passed to the formula evaluator.
func (calc Computation) InputPaths(c *Catalog, object string) ([]FieldPath, error) {
	var paths []FieldPath
	for _, name := range calc.Program.Dependencies {
		path, err := c.CalculationPath(object, name)
		if err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	if calc.Filter != nil {
		paths = append(paths, calc.Filter.Inputs...)
	}
	return paths, nil
}
