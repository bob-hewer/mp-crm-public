package expressions

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
)

// SavedHops examines accepted definitions only. Draft edits and new imports
// must bind against the frozen installation limit.
func SavedHops(c *metadata.Catalog, defs metadata.Definitions) int {
	hops := 0
	for object, def := range defs.Objects {
		if def.Inactive() {
			continue
		}
		for _, name := range []string{"preventDeleteWhen", "kanbanColumns", "pipeline", "pipelines", "filters"} {
			hops = max(hops, ConditionHops(c, object, def.Settings[name]))
		}
		for key, f := range def.Fields {
			if f.Inactive() {
				continue
			}
			for _, name := range []string{"rules", "filters", "toggleCreateWhen", "optionRules"} {
				hops = max(hops, ConditionHops(c, object, f.Settings[name]))
			}
			calc, ok := c.Computation(object, key)
			if !ok {
				continue
			}
			for _, name := range calc.Program.Dependencies {
				path, err := c.CalculationPath(object, name)
				if err == nil {
					hops = max(hops, path.Hops())
				}
			}
			if calc.Filter != nil {
				for _, p := range calc.Filter.Inputs {
					hops = max(hops, p.Hops())
				}
			}
		}
	}
	return hops
}

// ConditionHops walks structured containers (rules, saved views and triggers).
// Parse expression operands with the same grammar as the query compiler,
// so e.g. quoted dotted text cannot increase the limit.
func ConditionHops(c *metadata.Catalog, object string, raw json.RawMessage) int {
	var data any
	if len(raw) == 0 || json.Unmarshal(raw, &data) != nil {
		return 0
	}
	hops := 0
	path := func(key string, link bool) {
		if key == "" {
			return
		}
		if p, err := ResolvePath(c, object, key); err == nil {
			hops = max(hops, p.Hops())
			return
		}
		if p, err := ResolveCollection(c, object, key); err == nil {
			hops = max(hops, p.Hops())
			return
		}
		// Source rows and candidate filters can use a different root object.
		if parts, _, _, ok := formula.PathParts(key); ok {
			if link {
				hops = max(hops, len(parts))
			} else {
				hops = max(hops, len(parts)-1)
			}
		}
	}
	var operand func(*Formula)
	operand = func(f *Formula) {
		if f == nil {
			return
		}
		path(f.Field, false)
		path(f.Source, false)
		operand(f.Left)
		operand(f.Right)
		for _, arg := range f.Args {
			operand(arg)
		}
	}
	var visit func(any, bool)
	visit = func(value any, link bool) {
		switch node := value.(type) {
		case []any:
			for _, item := range node {
				visit(item, false)
			}
		case map[string]any:
			op, _ := node["op"].(string)
			if op != "" || link || len(node) == 1 {
				field, _ := node["field"].(string)
				_, _, singular := c.DisplayLink(object, field)
				path(field, link || op == "has" || op == "exists" || op == "matchesAllLinks" || op == "isNull" && singular)
				source, _ := node["source"].(string)
				path(strings.TrimPrefix(source, "$source."), link)
				if text, ok := node["expr"].(string); ok {
					f, _ := formula.ParseFormula(text)
					operand(f)
				}
			}
			for key, item := range node {
				if key == "value" && op != "" {
					if _, ok := item.(map[string]any); ok {
						visit(item, op == "matchesAllLinks")
					}
				} else {
					visit(item, false)
				}
			}
		}
	}
	visit(data, false)
	return hops
}
