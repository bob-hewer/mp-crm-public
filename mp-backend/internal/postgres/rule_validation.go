package postgres

import (
	"errors"
	"reflect"
	"slices"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

type ruleBefore struct {
	graph        *recordGraph
	restoring    bool
	requireValue bool
	recheckLinks bool
	rule         expressions.FieldRules
	values       map[string]any
	links        []records.Ref
	matches      map[*expressions.Predicate]bool
}

type ruleBaseline map[endpoint]ruleBefore

// Only a directly affected field needs the old membership, option inputs or
// value. Reading those for other fields would make an unrelated autosave
// depend on the caller's access to private rule inputs.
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
		for field := range node.data.Values {
			ep := endpoint{node.ref, field}
			g.touchRuleInput(ep, ep)
		}
	}
	affected, err := g.affectedPickers()
	if err != nil {
		return nil, err
	}
	for ep, rule := range affected {
		prior[ep] = ruleBefore{graph: g, rule: rule, recheckLinks: true}
	}
	for ref := range subjects {
		needBaseline := false
		for _, rule := range g.t.dynamic[ref.Object] {
			ep := endpoint{ref, rule.Field}
			_, assigned := g.ruleEdits[ep]
			// An edit condition alone must not require read access to an
			// untouched field on a new row. Defaults and inverse edits are
			// already tracked alongside the caller's assignments.
			validateValue := rule.Required != nil || rule.Invalid != nil || len(rule.Options) != 0 || len(rule.Filters) != 0
			if !validateValue && (rule.Editable == nil || g.isNew(ref) && !assigned) {
				continue
			}
			enforce := g.isNew(ref) || assigned || g.merge != nil && g.merge.restore && ref == g.root
			if !enforce && rule.Invalid == nil && rule.Required == nil {
				continue
			}
			prior[ep] = ruleBefore{graph: g, rule: rule, requireValue: enforce, recheckLinks: prior[ep].recheckLinks}
			needBaseline = needBaseline || enforce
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
			before, ok := prior[ep]
			if !ok || !before.requireValue {
				continue
			}
			before.values = old.values[ref]
			before.matches = map[*expressions.Predicate]bool{}
			if _, link := g.t.cat.RelationBinding(ref.Object, rule.Field); link {
				links, err := old.links(ref, rule.Field)
				if err != nil {
					return nil, err
				}
				before.links = links
			}
			for _, option := range rule.Options {
				if !option.Persisted || option.Predicate == nil {
					continue
				}
				predicate := option.Predicate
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

func (in *ruleInputs) validateRules(prior ruleBaseline, selected map[records.Ref]map[string]bool) error {
	if len(prior) == 0 {
		return nil
	}
	endpoints := sortedEndpoints(prior)
	var subjects []records.Ref
	var graph *recordGraph
	for _, ep := range endpoints {
		subjects = append(subjects, ep.anchor)
		if graph == nil {
			graph = prior[ep].graph
		}
	}
	if err := in.load(subjects); err != nil {
		return err
	}
	if err := in.loadCauseScopes(graph); err != nil {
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
	required, err := in.impact(before.graph, ref, rule, rule.Required)
	if err != nil {
		return err
	}
	validation := rule.Invalid
	if rule.OnEnter != nil {
		validation = rule.OnEnter
	}
	invalid, err := in.impact(before.graph, ref, rule, validation)
	if err != nil {
		return err
	}
	direct := before.requireValue || before.restoring
	if !direct && !before.recheckLinks && !required.touched && !invalid.touched {
		return nil
	}
	values := in.values[ref]
	var links []records.Ref
	var changed, present bool
	if ft.Relation != "" {
		links, err = in.links(ref, key)
		if err != nil {
			return err
		}
		present = len(links) > 0
		changed = direct && !sameMembership(before.links, links)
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
			changed = changed || direct && !reflect.DeepEqual(previous, current)
			if records.MissingRequiredInput(f.Type, current) {
				present = false
			}
		}
	}
	// Reactivation checks today's requirements, validation and relation
	// predicates. Existing values weren't edited or picked from an option list.
	if before.restoring {
		changed = false
	}
	// A creation form can remain incomplete until final submission. On
	// persisted rows the edit selects the checks, the final graph supplies
	// every input (including those omitted from the request).
	check := selected == nil || selected[ref][key] || ft.Relation != "" && changed
	if check && changed && rule.Editable != nil {
		flip, err := in.match(ref, records.Ref{}, rule.Editable)
		if err != nil {
			return err
		}
		if flip == f.BaseEditable() {
			return &records.FieldError{Field: key, Code: "not_editable"}
		}
	}
	var problems []error
	enforce := direct || required.touched
	if selected != nil {
		enforce = check
	}
	if enforce && !present && rule.Required != nil {
		flip, err := in.match(ref, records.Ref{}, rule.Required)
		if err != nil {
			return err
		}
		if flip != (string(f.Settings["required"]) == "true") {
			required.add(in, before.graph, ep)
			problems = append(problems, &records.FieldError{Field: key, Code: "required", CausedBy: required.causes})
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
	// Selection-only predicates apply on assignment. Link comparisons
	// additionally constrain retained values when a dependency changes.
	if !direct && !before.recheckLinks {
		links = nil
	}
	for _, member := range links {
		predicate := rule.Filters[member.Object]
		if predicate == nil {
			continue
		}
		if !direct || slices.Contains(before.links, member) {
			if before.recheckLinks && predicate.LinkMatch != nil {
				predicate = &expressions.Predicate{LinkMatch: predicate.LinkMatch}
			} else {
				continue
			}
		}
		// A context mismatch on a new draft node belongs to its projection.
		// Still enforce ordinary selection rules and every persisted write.
		if selected != nil && predicate.LinkMatch != nil && before.graph.isNew(ref) {
			ordinary := *predicate
			ordinary.LinkMatch = nil
			predicate = &ordinary
		}
		match, err := in.matchCandidate(member, ref, predicate)
		if err != nil {
			return err
		}
		if !match {
			return &records.FieldError{Field: key, Code: "relation_filtered"}
		}
	}
	validate := direct || invalid.touched
	if selected != nil {
		validate = check
	}
	if rule.OnEnter != nil {
		// An explicit entry gate reacts to edits of its own inputs even
		// between two matching states. Other edits keep its entry-only semantics.
		validate = invalid.touched || before.restoring || before.graph.isNew(ref) ||
			before.graph.merge != nil && before.graph.merge.restore && ref == before.graph.root
	}
	if validate && rule.Invalid != nil {
		failed, private, err := in.invalidWhen(ref, rule)
		if errors.Is(err, records.ErrForbidden) {
			return &records.RuleAccessError{Object: ref.Object, Field: key}
		}
		if err != nil {
			return err
		}
		if failed {
			problem := validationIssue(ref, rule)
			if private {
				if !in.fieldReadable(ref, key) {
					return records.ErrForbidden
				}
				problem.DiagnosticCode = problem.Code
				problem.Code = "invalid_value"
				problem.Params = nil
			} else {
				invalid.add(in, before.graph, ep)
				problem.CausedBy = invalid.causes
			}
			problems = append(problems, problem)
		}
	}
	return errors.Join(problems...)
}

func validationIssue(ref records.Ref, rule expressions.FieldRules) *records.FieldError {
	return &records.FieldError{Object: ref.Object, ID: ref.ID, Field: rule.Field, Code: "invalid_when", Params: map[string]any{"message": rule.Message}}
}

// Reads and writes evaluate the same predicate. A read reports an active
// violation as a warning, a relevant write rejects the entire command.
func (in *ruleInputs) invalidWhen(ref records.Ref, rule expressions.FieldRules) (bool, bool, error) {
	if rule.OnEnter != nil {
		entered, err := in.match(ref, records.Ref{}, rule.OnEnter)
		if err != nil || !entered {
			return false, false, err
		}
	}
	candidates := []records.Ref{ref}
	if rule.RelatedObject != "" {
		links, err := in.links(ref, rule.Field)
		if err != nil {
			return false, false, err
		}
		candidates = links
	}
	// Check the whole input set before returning a correction message.
	// A hidden dependency must not turn a rejected write into a success.
	var failed, private bool
	for _, candidate := range candidates {
		if rule.RelatedObject != "" && candidate.Object != rule.RelatedObject {
			continue
		}
		invalid, err := in.matchInputs(candidate, ref, rule.Invalid, &private)
		if err != nil {
			return false, false, err
		}
		failed = failed || invalid
	}
	if private && !failed {
		return false, true, records.ErrForbidden
	}
	return failed, private, nil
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
	if rule.InitiallyHidden {
		state.Visible = new(false)
	}
	if in.t.actor.KeyID != "" {
		rule.ToggleCreate = nil
	}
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
		{rule.Visible, !rule.InitiallyHidden, &state.Visible},
		{rule.ToggleCreate, string(f.Settings["allowCreateRelation"]) != "false", &state.AllowCreateRelation},
		{rule.Required, string(f.Settings["required"]) == "true", &state.Required},
		{rule.Editable, f.BaseEditable(), &state.Editable},
	} {
		if v.predicate == nil {
			continue
		}
		flip, err := in.match(ref, records.Ref{}, v.predicate)
		if v.out == &state.AllowCreateRelation && (errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, errRuleLinkLimit)) {
			// An unavailable creation hint must not erase a visibility rule.
			continue
		}
		if err != nil {
			return state, err
		}
		result := v.base != flip
		// Channel and system restrictions still apply when the rule opens editing.
		if v.out == &state.Editable && result {
			create := false
			if in.draft != nil {
				node, ok := in.draft.Lookup(ref)
				create = ok && node.IsDraft()
			}
			result = records.WritableField(in.t.cat, in.t.actor, ref.Object, rule.Field, create)
		}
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
	return in.statesFor(ref, in.t.dynamic[ref.Object])
}

func hasRuleState(rule expressions.FieldRules) bool {
	return rule.InitiallyHidden || rule.ToggleCreate != nil || rule.Visible != nil || rule.Required != nil || rule.Editable != nil || len(rule.Options) > 0
}

func (in *ruleInputs) statesFor(ref records.Ref, rules []expressions.FieldRules) (map[string]records.RuleState, error) {
	out := map[string]records.RuleState{}
	for _, rule := range rules {
		if !hasRuleState(rule) {
			continue
		}
		state, err := in.state(ref, rule)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || in.draft == nil && errors.Is(err, errRuleLinkLimit) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if state != (records.RuleState{}) {
			out[rule.Field] = state
		}
	}
	return out, nil
}
