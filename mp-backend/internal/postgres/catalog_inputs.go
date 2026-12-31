package postgres

import (
	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
)

type boundInput struct {
	field     uuid.UUID
	attribute *uuid.UUID
}

// Walk compiler bindings, never literals, display captions or unparsed
// expressions. Every hop retains the identity of its own field and attribute.
func bindCatalogInputs(c *metadata.Catalog) (map[string][]boundInput, error) {
	out := map[string][]boundInput{}
	rules, err := expressions.CompileRules(c)
	if err != nil {
		return nil, err
	}
	var address string
	add := func(object string, a metadata.Attribute) {
		if a.Field == "" {
			return
		}
		ref := boundInput{field: fieldID(object, a.Field)}
		if a.Key != "" {
			id := metadataID("attribute", object+"."+a.Key)
			ref.attribute = &id
		}
		out[address] = append(out[address], ref)
	}
	path := func(input metadata.FieldPath) {
		for part := &input; part != nil; part = part.Projection {
			for _, step := range part.Steps {
				add(step.Object, step.Link)
			}
			add(part.Object, part.Attribute)
		}
	}
	var predicate func(string, *expressions.Predicate)
	predicate = func(object string, p *expressions.Predicate) {
		if p == nil {
			return
		}
		for _, key := range sortedKeys(p.Inputs) {
			path(p.Inputs[key])
		}
		if p.LinkMatch != nil {
			for _, s := range p.LinkMatch.Candidate {
				add(s.Object, s.Link)
			}
			for _, s := range p.LinkMatch.Source {
				add(s.Object, s.Link)
			}
		}
		for _, k := range sortedKeys(p.Related) {
			member := p.Related[k]
			add(object, metadata.Attribute{Field: member.Field})
			predicate(object, member.Filter)
		}
	}
	for object := range c.RecordObjects() {
		address = object + "/settings/preventDeleteWhen"
		p, err := expressions.DeletePredicate(c, object)
		if err != nil {
			return nil, err
		}
		predicate(object, p)
		for _, r := range rules[object] {
			prefix := object + "/fields/" + r.Field + "/settings/"
			bind := func(key string, p *expressions.Predicate) { address = prefix + key; predicate(object, p) }
			bind("rules/visible", r.Visible)
			bind("rules/required", r.Required)
			bind("rules/editable", r.Editable)
			bind("rules/validation/invalidWhen", r.Invalid)
			bind("rules/validation/onEnter", r.OnEnter)
			bind("toggleCreateWhen", r.ToggleCreate)
			for _, o := range r.Options {
				bind("optionRules", o.Predicate)
			}
			for target, p := range r.Filters {
				address = prefix + "filters/" + target
				predicate(target, p)
			}
		}
		fields, _ := c.RecordFields(object)
		for _, field := range fields {
			calc, ok := c.Computation(object, field)
			if !ok {
				continue
			}
			f, _, _ := c.RecordField(object, field)
			for _, setting := range []string{"formula", "calculation", "expressionTemplate"} {
				if f.Settings[setting] == nil {
					continue
				}
				address = object + "/fields/" + field + "/settings/" + setting
				paths, err := calc.InputPaths(c, object)
				if err != nil {
					return nil, err
				}
				for _, input := range paths {
					path(input)
				}
			}
		}
	}
	return out, nil
}
