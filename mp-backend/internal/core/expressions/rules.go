package expressions

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// RuleFilter converts the field editor's ordered conjunction into the exact
// tree accepted by query and in-memory executors. Empty lists match all rows.
func RuleFilter(conditions []json.RawMessage) (json.RawMessage, error) {
	switch len(conditions) {
	case 0:
		return nil, nil
	case 1:
		return conditions[0], nil
	default:
		return json.Marshal(map[string]any{"op": "and", "args": conditions})
	}
}

// Predicate stores every required input, including those in branches that
// may short circuit. Resolve and authorize all of them before evaluation.
type Predicate struct {
	LinkMatch *LinkMatch
	Tree      *Node
	Inputs    map[string]Path
	Related   map[string]RelatedPredicate
}

type RelatedPredicate struct {
	Field  string
	Filter *Predicate
}

type OptionRule struct {
	Predicate *Predicate
	Persisted bool
	Keys      []string
}

type FieldRules struct {
	InitiallyHidden                                             bool
	Field                                                       string
	Visible, Required, Editable, Invalid, OnEnter, ToggleCreate *Predicate
	RelatedObject, Message                                      string
	Options                                                     []OptionRule
	OptionKeys                                                  []string
	Filters                                                     map[string]*Predicate
}

type RulePlan map[string][]FieldRules

type invalidRulePath struct {
	object, path string
	err          error
}

func (e *invalidRulePath) Error() string { return e.err.Error() }
func (e *invalidRulePath) Unwrap() error { return e.err }

func ruleDependency(c *metadata.Catalog, err error, location string) error {
	var input *invalidRulePath
	if errors.As(err, &input) {
		if dependency := c.InactiveReference(input.object, input.path, "rule", location); dependency != nil {
			return dependency
		}
	}
	return err
}

// CompileRules binds all conditions before schema publication. The resulting
// immutable plan is also used for both record writes and private previews.
func CompileRules(c *metadata.Catalog) (RulePlan, error) {
	plan := RulePlan{}
	for _, object := range slices.Sorted(c.RecordObjects()) {
		if _, err := DeletePredicate(c, object); err != nil {
			if dep := ruleDependency(c, err, object+" · preventDeleteWhen"); dep != err {
				return nil, dep
			}
			issue := metadata.InvalidSetting("invalid_condition", nil, err)
			return nil, metadata.AtObjectSource(object, metadata.AtSourcePath("/settings/preventDeleteWhen", issue))
		}
		fields, _ := c.RecordFields(object)
		for _, field := range fields {
			f, _, _ := c.RecordField(object, field)
			if f.Settings["calculation"] != nil {
				if calc, ok := c.Computation(object, field); ok && calc.Filter != nil {
					if _, err := RollupPredicate(c, calc.Filter); err != nil {
						issue := metadata.InvalidSetting("invalid_condition", nil, err)
						return nil, metadata.AtObjectSource(object, metadata.AtSourcePath(metadata.SourcePointer("fields", field, "settings", "calculation", "filter"), issue))
					}
				}
			}
			if string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true" {
				continue
			}
			var rule FieldRules
			rule.Field = field
			rule.InitiallyHidden = string(f.Settings["visible"]) == "false"
			for _, setting := range []string{"rules", "optionRules", "filters", "toggleCreateWhen"} {
				raw := f.Settings[setting]
				if raw == nil {
					continue
				}
				if err := rule.compileSetting(c, object, f, setting, raw); err != nil {
					if _, ok := metadata.ObjectChangeIssue(err); ok {
						return nil, err
					}
					if dep := ruleDependency(c, err, object+" · "+field+" · "+setting); dep != err {
						return nil, dep
					}
					issue := metadata.InvalidSetting("invalid_condition", nil, err)
					return nil, metadata.AtObjectSource(object, metadata.AtSourcePath(metadata.SourcePointer("fields", field, "settings", setting), issue))
				}
			}
			if rule.InitiallyHidden || rule.ToggleCreate != nil || rule.Visible != nil || rule.Required != nil || rule.Editable != nil || rule.Invalid != nil || len(rule.Options) > 0 || len(rule.Filters) > 0 {
				plan[object] = append(plan[object], rule)
			}
		}
	}
	return plan, nil
}

// Both executors use the same member scope and type checks as publication.
func RollupPredicate(c *metadata.Catalog, filter *metadata.RollupFilter) (*Predicate, error) {
	if filter == nil {
		return nil, nil
	}
	return BindPredicate(c, filter.Object, "", []json.RawMessage{filter.Raw})
}

func (r *FieldRules) compileSetting(c *metadata.Catalog, object string, f metadata.Field, setting string, raw json.RawMessage) error {
	targets := c.RelationTargets(object, r.Field)
	switch setting {
	case "toggleCreateWhen":
		var conditions []json.RawMessage
		if err := json.Unmarshal(raw, &conditions); err != nil {
			return err
		}
		var err error
		r.ToggleCreate, err = BindPredicate(c, object, "", conditions)
		return err
	case "rules":
		var v struct {
			Visible, Required, Editable []json.RawMessage
			Validation                  struct {
				InvalidWhen, OnEnter   []json.RawMessage
				Message, RelatedObject string
			}
		}
		if err := json.Unmarshal(raw, &v); err != nil {
			return err
		}
		var err error
		if r.Visible, err = BindPredicate(c, object, "", v.Visible); err != nil {
			return ruleDependency(c, err, object+" · "+r.Field+" · visible")
		}
		if r.Required, err = BindPredicate(c, object, "", v.Required); err != nil {
			return ruleDependency(c, err, object+" · "+r.Field+" · required")
		}
		if r.Editable, err = bindPredicate(c, object, "", v.Editable, false, true); err != nil {
			return ruleDependency(c, err, object+" · "+r.Field+" · editable")
		}
		if len(v.Validation.InvalidWhen) == 0 {
			return nil
		}
		r.Message = strings.TrimSpace(v.Validation.Message)
		if r.Message == "" {
			return records.ErrInvalid
		}
		subject, source := object, ""
		r.RelatedObject = v.Validation.RelatedObject
		if r.RelatedObject != "" {
			if !slices.Contains(targets, r.RelatedObject) {
				return records.ErrInvalid
			}
			subject, source = r.RelatedObject, object
			if r.OnEnter, err = BindPredicate(c, object, "", v.Validation.OnEnter); err != nil {
				return err
			}
		}
		r.Invalid, err = BindPredicate(c, subject, source, v.Validation.InvalidWhen)
		return err
	case "optionRules":
		var options []json.RawMessage
		if data := f.Settings["options"]; data != nil {
			if err := json.Unmarshal(data, &options); err != nil {
				return err
			}
		}
		keys := map[string]bool{}
		for _, opt := range options {
			var item struct {
				Key    string
				Active *bool
			}
			if json.Unmarshal(opt, &item.Key) != nil {
				if err := json.Unmarshal(opt, &item); err != nil {
					return err
				}
			}
			keys[item.Key] = true
			if item.Active == nil || *item.Active {
				r.OptionKeys = append(r.OptionKeys, item.Key)
			}
		}
		var list []struct {
			Conditions []json.RawMessage
			OptionKeys []string
			Input      string
		}
		if err := json.Unmarshal(raw, &list); err != nil {
			return err
		}
		for _, v := range list {
			seen := map[string]bool{}
			for _, key := range v.OptionKeys {
				if !keys[key] || seen[key] {
					return records.ErrInvalid
				}
				seen[key] = true
			}
			condition, err := BindPredicate(c, object, "", v.Conditions)
			if err != nil {
				return err
			}
			r.Options = append(r.Options, OptionRule{condition, v.Input == "persisted", v.OptionKeys})
		}
	case "filters":
		var filters map[string][]json.RawMessage
		if err := json.Unmarshal(raw, &filters); err != nil {
			return err
		}
		r.Filters = map[string]*Predicate{}
		for _, target := range slices.Sorted(maps.Keys(filters)) {
			if !slices.Contains(targets, target) {
				return records.ErrInvalid
			}
			p, err := bindCandidateFilter(c, target, object, filters[target])
			if err != nil {
				return err
			}
			if p != nil {
				r.Filters[target] = p
			}
		}
	}
	return nil
}

// BindPredicate compiles a conjunction of record conditions against the published schema.
// An empty source disallows references to a second record.
func BindPredicate(c *metadata.Catalog, object, source string, list []json.RawMessage) (*Predicate, error) {
	return bindPredicate(c, object, source, list, false, false)
}

func bindPredicate(c *metadata.Catalog, object, source string, list []json.RawMessage, taskRelations, editability bool) (*Predicate, error) {
	if len(list) == 0 {
		return nil, nil
	}
	raw, err := RuleFilter(list)
	if err != nil {
		return nil, err
	}
	tree, err := parseFilter(raw, "", taskRelations)
	if err != nil {
		return nil, err
	}
	return bindTree(c, object, source, tree, editability)
}

func bindTree(c *metadata.Catalog, object, source string, tree *Node, editability bool) (*Predicate, error) {
	p := &Predicate{Tree: tree, Inputs: map[string]Path{}}
	kind := func(key string) (string, error) {
		obj, path := object, key
		if strings.HasPrefix(key, "$source.") {
			obj, path = source, strings.TrimPrefix(key, "$source.")
		}
		if obj == "" {
			return "", records.ErrInvalid
		}
		bound, err := ResolvePath(c, obj, path)
		if err != nil {
			bound, err = ResolveCollection(c, obj, path)
		}
		if err != nil {
			return "", &invalidRulePath{obj, path, err}
		}
		p.Inputs[key] = bound
		return bound.Kind, nil
	}
	var bind func(*Node) error
	bind = func(n *Node) error {
		if n.Field != "" && n.Field != metadata.PersistedOperand && c.InactiveReference(object, n.Field, "rule", "") != nil {
			return &invalidRulePath{object, n.Field, records.ErrInvalid}
		}
		if n.Op == "exists" {
			if _, err := LinkAttribute(c, object, n.Field); err != nil || !slices.Contains(c.RelationTargets(object, n.Field), object) {
				return records.ErrInvalid
			}
			filter, err := bindTree(c, object, "", n.Args[0], false)
			if err != nil {
				return err
			}
			// Pre-authorize the complete member set as one boolean input.
			// This reserved key cannot collide with an authored field path.
			if p.Related == nil {
				p.Related = map[string]RelatedPredicate{}
			}
			key := fmt.Sprintf("$exists.%d", len(p.Related))
			p.Related[key] = RelatedPredicate{Field: n.Field, Filter: filter}
			*n = Node{Op: "eq", Field: key, Value: true}
			return nil
		}
		if len(n.Args) > 0 {
			for _, child := range n.Args {
				if err := bind(child); err != nil {
					return err
				}
			}
			return nil
		}
		if n.Field == metadata.PersistedOperand {
			if !editability || n.Op != "eq" && n.Op != "ne" {
				return records.ErrInvalid
			}
			return checkLiteral(n.Op, "boolean", n.Value)
		}
		_, _, singleLink := c.DisplayLink(object, n.Field)
		if n.Op == "has" || n.Op == "isNull" && singleLink {
			a, err := LinkAttribute(c, object, n.Field)
			if err != nil {
				return err
			}
			// Bind a to-many endpoint once as a UUID collection. Its has
			// predicate is membership, even when another node (e.g. COUNT)
			// refers to that same path. Preserve the authored settings.
			if !c.SingularLink(object, a.Field) {
				collection, err := ResolveCollection(c, object, n.Field)
				if err != nil {
					return err
				}
				p.Inputs[n.Field] = collection
				n.Op = "contains"
				err = checkLiteral(n.Op, collection.Kind, n.Value)
				return err
			}
			_, target, _ := strings.Cut(n.Field, ":")
			p.Inputs[n.Field] = Path{Object: object, Kind: "relation", Attribute: a, Target: target}
			if n.Op == "isNull" {
				return Validate(n.Op, "relation", "")
			}
			err = checkLiteral(n.Op, "relation", n.Value)
			return err
		}
		if err := CheckCurrencies(c, n, object, source); err != nil {
			return err
		}
		var left, right string
		var err error
		if n.LeftExpr != nil {
			left, err = n.LeftExpr.ResultKind(kind)
		} else {
			left, err = kind(n.Field)
		}
		if err != nil {
			return err
		}
		if n.LeftExpr != nil || n.RightExpr != nil {
			left = compareKind(left)
		}
		switch {
		case n.Op == "isNull":
			return Validate(n.Op, left, "")
		case n.RightExpr != nil:
			right, err = n.RightExpr.ResultKind(kind)
		case n.Reference != "":
			right, err = kind(n.Reference)
		case n.Source != "":
			right, err = kind("$source." + n.Source)
		default:
			err = checkLiteral(n.Op, left, n.Value)
			if err == nil && strings.TrimSuffix(left, "[]") == "objectType" {
				lhs, _ := n.Operands()
				key := lhs.Field
				if lhs.Op == "source" {
					key = "$source." + lhs.Source
				}
				return ValidateObjectTypes(c, p.Inputs[key], n.Value)
			}
			return err
		}
		if err != nil {
			return err
		}
		if n.LeftExpr != nil || n.RightExpr != nil {
			right = compareKind(right)
		}
		return Validate(n.Op, left, right)
	}
	if err := bind(tree); err != nil {
		return nil, fmt.Errorf("cannot bind %s predicate: %w", object, err)
	}
	return p, nil
}

func DeletePredicate(c *metadata.Catalog, object string) (*Predicate, error) {
	raw := c.DeleteConditions(object)
	if raw == nil {
		return nil, nil
	}
	var conditions []json.RawMessage
	if err := json.Unmarshal(raw, &conditions); err != nil {
		return nil, err
	}
	return BindPredicate(c, object, "", conditions)
}
