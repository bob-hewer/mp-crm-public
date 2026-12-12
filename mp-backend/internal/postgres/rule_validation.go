package postgres

import (
	"errors"
	"reflect"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

type ruleBefore struct {
	node         *plannedRecord
	restoring    bool
	requireValue bool
	rule         expressions.FieldRules
	values       map[string]any
	links        []records.Ref
	matches      map[*expressions.Predicate]bool
}

type ruleBaseline map[endpoint]ruleBefore

// Capture gates and persisted option predicates before any edge or row is
// written. A later evaluation must not follow a link replaced by this command.
func (g *recordGraph) captureRules() (ruleBaseline, error) {
	if g.t.ruleError != nil {
		return nil, g.t.ruleError
	}
	if len(g.t.dynamic) == 0 {
		return nil, nil
	}
	old := g.t.ruleInputs(nil)
	prior := ruleBaseline{}
	var existing []records.Ref
	subjects := map[records.Ref]bool{}
	for ref := range g.changed {
		subjects[ref] = true
	}
	for _, node := range g.nodes {
		subjects[node.ref] = true
	}
	for ref := range subjects {
		needBaseline := false
		for _, rule := range g.t.dynamic[ref.Object] {
			if rule.Required == nil && rule.Editable == nil && rule.Invalid == nil && len(rule.Options) == 0 && len(rule.Filters) == 0 {
				continue
			}
			ep := endpoint{ref, rule.Field}
			enforce := g.isNew(ref)
			if node := g.nodes[ref.ID]; node != nil {
				_, value := node.data.Values[rule.Field]
				_, relation := node.data.Relations[rule.Field]
				enforce = enforce || value || relation
			}
			// An omitted scalar with only a requiredness rule cannot block a
			// partial save. Detail projection computes its warning if readable.
			if !enforce && rule.Invalid == nil && rule.Editable == nil && len(rule.Options) == 0 && len(rule.Filters) == 0 {
				if _, link := g.t.cat.RelationBinding(ref.Object, rule.Field); !link {
					continue
				}
			}
			prior[ep] = ruleBefore{node: g.nodes[ref.ID], rule: rule, requireValue: enforce}
			needBaseline = true
		}
		if needBaseline && !g.isNew(ref) {
			existing = append(existing, ref)
		}
	}
	if err := old.load(existing); err != nil {
		return nil, err
	}
	for _, ref := range existing {
		for _, rule := range g.t.dynamic[ref.Object] {
			ep := endpoint{ref, rule.Field}
			if _, ok := prior[ep]; !ok {
				continue
			}
			before := ruleBefore{node: prior[ep].node, rule: rule, requireValue: prior[ep].requireValue, values: old.values[ref], matches: map[*expressions.Predicate]bool{}}
			if _, link := g.t.cat.RelationBinding(ref.Object, rule.Field); link {
				links, err := old.links(ref, rule.Field)
				if err != nil {
					return nil, err
				}
				before.links = links
			}
			for _, predicate := range persistedPredicates(rule) {
				match, err := old.match(ref, records.Ref{}, predicate)
				if err != nil {
					return nil, err
				}
				before.matches[predicate] = match
			}
			prior[ep] = before
		}
	}
	return prior, nil
}

func persistedPredicates(r expressions.FieldRules) []*expressions.Predicate {
	var predicates []*expressions.Predicate
	if r.OnEnter != nil {
		predicates = append(predicates, r.OnEnter)
	}
	for _, option := range r.Options {
		if option.Persisted && option.Predicate != nil {
			predicates = append(predicates, option.Predicate)
		}
	}
	return predicates
}

func (in *ruleInputs) validateRules(prior ruleBaseline, selected map[records.Ref]map[string]bool) error {
	if len(prior) == 0 {
		return nil
	}
	endpoints := sortedEndpoints(prior)
	var subjects []records.Ref
	for _, ep := range endpoints {
		subjects = append(subjects, ep.anchor)
	}
	if err := in.load(subjects); err != nil {
		return err
	}
	var problems []error
	for _, ep := range endpoints {
		err := in.validateField(ep, prior[ep], selected)
		if err == nil {
			continue
		}
		if len(records.ValidationIssues(err)) == 0 {
			return err
		}
		problems = append(problems, records.WithRecord(err, ep.anchor))
	}
	return errors.Join(problems...)
}

func (in *ruleInputs) validateField(ep endpoint, before ruleBefore, selected map[records.Ref]map[string]bool) error {
	rule := before.rule
	ref, key := ep.anchor, ep.field
	f, ft, _ := in.t.cat.RecordField(ref.Object, key)
	values := in.values[ref]
	var links []records.Ref
	var err error
	var changed, present bool
	if ft.Relation != "" {
		links, err = in.links(ref, key)
		if err != nil {
			return err
		}
		present = len(links) > 0
		changed = !sameMembership(before.links, links)
	} else {
		present = true
		for attr := range ft.RecordInputKeys(key) {
			if !in.available(ref, key, attr) {
				return records.ErrForbidden
			}
			current := values[attr]
			// Projection represents a fresh empty collection as [].
			// That default alone is not an edit of a protected field.
			previous := before.values[attr]
			if ft.Collection && previous == nil {
				previous = []any{}
			}
			if ft.Collection && current == nil {
				current = []any{}
			}
			changed = changed || !reflect.DeepEqual(previous, current)
			if current == nil {
				present = false
			}
			switch v := current.(type) {
			case string:
				if strings.TrimSpace(v) == "" {
					present = false
				}
			case []any:
				if len(v) == 0 {
					present = false
				}
			}
		}
	}
	// Reactivation checks today's requirements, validation and relation
	// predicates. Existing values weren't edited or picked from an option list.
	if before.restoring {
		changed = false
	}
	// A blur may leave other mandatory fields incomplete. Save always checks
	// every rule against the final state, including omitted persisted inputs.
	check := selected == nil || selected[ref][key] || ft.Relation != "" && changed
	if check && changed && rule.Editable != nil {
		blocked, err := in.match(ref, records.Ref{}, rule.Editable)
		if err != nil {
			return err
		}
		if blocked {
			return &records.FieldError{Field: key, Code: "not_editable"}
		}
	}
	// An autosave can make a different field mandatory. Report its absence
	// on the saved row. Only creation, restoration and an explicit assignment
	// (including removal via the inverse field) must supply a value.
	enforce := before.requireValue || before.restoring || changed
	if selected != nil {
		enforce = check
	}
	if enforce && !present && rule.Required != nil {
		flip, err := in.match(ref, records.Ref{}, rule.Required)
		if err != nil {
			return err
		}
		if flip != (string(f.Settings["required"]) == "true") {
			return &records.FieldError{Field: key, Code: "required"}
		}
	}
	if check && changed && len(rule.Options) > 0 && (f.Type == "enum" || f.Type == "multi_enum") {
		options, restricted, err := in.allowedOptions(ref, rule, before)
		if err != nil {
			return err
		}
		if restricted {
			old := selectedOptions(before.values[key])
			for _, v := range selectedOptions(values[key]) {
				if !slices.Contains(old, v) && !slices.Contains(options, v) {
					return &records.FieldError{Field: key, Code: "option_unavailable"}
				}
			}
		}
	}
	for _, member := range links {
		predicate := rule.Filters[member.Object]
		if predicate == nil || slices.Contains(before.links, member) {
			continue
		}
		match, err := in.match(member, ref, predicate)
		if err != nil {
			return err
		}
		if !match {
			return &records.FieldError{Field: key, Code: "relation_filtered"}
		}
	}
	if rule.Invalid == nil || (!check && rule.OnEnter == nil) {
		return nil
	}
	if rule.OnEnter != nil {
		if before.matches[rule.OnEnter] {
			return nil
		}
		entered, err := in.match(ref, records.Ref{}, rule.OnEnter)
		if err != nil || !entered {
			return err
		}
	}
	candidates := []records.Ref{ref}
	if rule.RelatedObject != "" {
		candidates = links
	}
	for _, candidate := range candidates {
		if rule.RelatedObject != "" && candidate.Object != rule.RelatedObject {
			continue
		}
		invalid, err := in.match(candidate, ref, rule.Invalid)
		if err != nil {
			return err
		}
		if invalid {
			problem := &records.FieldError{Field: key, Code: "invalid_when", Params: map[string]any{"message": rule.Message}}
			if n := before.node; n != nil {
				action := "update"
				if n.create {
					action = "create"
				}
				// For a related check the predicate belongs to another record.
				// Only the entry condition can identify an edit of this owner.
				local := rule.Invalid
				if rule.RelatedObject != "" {
					local = nil
				}
				problem.CausedBy = ruleCauses(ref, action, func(field, attr string) bool {
					_, ok := n.data.Values[field]
					return ok && in.available(ref, field, attr)
				}, rule.OnEnter, local)
			}
			return problem
		}
	}
	return nil
}

func sameMembership(a, b []records.Ref) bool {
	if len(a) != len(b) {
		return false
	}
	for _, r := range a {
		if !slices.Contains(b, r) {
			return false
		}
	}
	return true
}

func selectedOptions(value any) []string {
	var result []string
	switch v := value.(type) {
	case string:
		result = append(result, v)
	case []any:
		for _, item := range v {
			if key, ok := item.(string); ok {
				result = append(result, key)
			}
		}
	}
	return result
}

// The first matching rule narrows the active local keys. No match leaves
// all active options available. A matching empty list is intentionally empty.
func (in *ruleInputs) allowedOptions(ref records.Ref, rule expressions.FieldRules, before ruleBefore) ([]string, bool, error) {
	for _, option := range rule.Options {
		match := option.Predicate == nil || before.matches[option.Predicate]
		if !option.Persisted {
			var err error
			match, err = in.match(ref, records.Ref{}, option.Predicate)
			if err != nil {
				return nil, false, err
			}
		}
		if match {
			allowed := []string{}
			for _, key := range rule.OptionKeys {
				if slices.Contains(option.Keys, key) {
					allowed = append(allowed, key)
				}
			}
			return allowed, true, nil
		}
	}
	return append([]string{}, rule.OptionKeys...), false, nil
}

// Visibility and editability are presentation hints. Access checks on reads
// and mutations remain authoritative regardless of rule outputs.
func (in *ruleInputs) state(ref records.Ref, rule expressions.FieldRules) (records.RuleState, error) {
	f, ft, _ := in.t.cat.RecordField(ref.Object, rule.Field)
	state := records.RuleState{}
	for _, a := range ft.Attributes {
		if !in.available(ref, rule.Field, rule.Field+a.Suffix) {
			return state, records.ErrForbidden
		}
	}
	for _, v := range []struct {
		predicate *expressions.Predicate
		base      bool
		out       **bool
	}{
		{rule.Visible, true, &state.Visible},
		{rule.Required, string(f.Settings["required"]) == "true", &state.Required},
		{rule.Editable, string(f.Settings["editability"]) != `"read_only"`, &state.Editable},
	} {
		if v.predicate == nil {
			continue
		}
		flip, err := in.match(ref, records.Ref{}, v.predicate)
		if err != nil {
			return state, err
		}
		result := v.base != flip
		*v.out = &result
	}
	if len(rule.Options) > 0 {
		prior := ruleBefore{matches: map[*expressions.Predicate]bool{}}
		baseline := in
		if in.draft != nil {
			baseline = nil
			if node, ok := in.draft.Lookup(ref); ok && !node.IsDraft() {
				baseline = in.t.ruleInputs(nil)
				if err := baseline.load([]records.Ref{ref}); err != nil {
					return state, err
				}
			}
		}
		if baseline != nil {
			for _, option := range rule.Options {
				if !option.Persisted || option.Predicate == nil {
					continue
				}
				match, err := baseline.match(ref, records.Ref{}, option.Predicate)
				if err != nil {
					return state, err
				}
				prior.matches[option.Predicate] = match
			}
		}
		keys, _, err := in.allowedOptions(ref, rule, prior)
		if err != nil {
			return state, err
		}
		state.OptionKeys = &keys
	}
	return state, nil
}

func (in *ruleInputs) states(ref records.Ref) (map[string]records.RuleState, error) {
	out := map[string]records.RuleState{}
	for _, rule := range in.t.dynamic[ref.Object] {
		if rule.Visible == nil && rule.Required == nil && rule.Editable == nil && len(rule.Options) == 0 {
			continue
		}
		state, err := in.state(ref, rule)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out[rule.Field] = state
	}
	return out, nil
}
