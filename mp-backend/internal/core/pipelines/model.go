// Package pipelines binds stage graphs to a published record model. A transition
// produces one ordinary record command, including all of its effects.
package pipelines

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Limits struct {
	WIP         int `json:"wip"`
	PerAssignee int `json:"perAssignee"`
}

type Model struct {
	Key, Selector, Label       string
	CompleteLabel, CancelLabel string
	Alternatives               []*Model
	StageOrder                 []string
	Limits
	Field                   string
	Assignee                string
	Start, Success, Failure string
	Stages                  map[string]Stage
	Transitions             []Transition
}

type Stage struct {
	Limits
	Kind string
	expressions.ColumnConditions
}

func (s Stage) Final() bool { return s.Kind == "success" || s.Kind == "failure" }

type Transition struct {
	Action
	// Action.Required is the enabled union advertised to clients. Keep
	// the authored route requirements independent of stage policy.
	RouteRequired []string
	Conditions    *expressions.Predicate
	Disabled      bool
	Roles         []string
	Automations   []records.WorkflowBinding
	Effects       []effect
}

type effect struct {
	field, kind string
	columns     map[string]any
}

// A single pipeline defaults to "main". A multi-pipeline object shares one
// stage field and one create-only selector, with a graph per selector option.
// The first graph owns pre-existing rows without a selector.
func (m *Model) Variants() []*Model {
	return append([]*Model{m}, m.Alternatives...)
}

func (m *Model) HasStage(key string) bool {
	for _, graph := range m.Variants() {
		if _, ok := graph.Stages[key]; ok {
			return true
		}
	}
	return false
}

func (m *Model) Select(key string) *Model {
	// Older reports omit the key of a single graph.
	if m.Key == key || key == "" && m.Selector == "" {
		return m
	}
	for _, other := range m.Alternatives {
		if other.Key == key {
			return other
		}
	}
	return nil
}

// Store the primary graph under the original empty key so adding a second
// graph never cuts off pre-existing visits or rewrites their provenance.
func (m *Model) VisitKey(key string) string {
	if m.Key == key {
		return ""
	}
	return key
}

type definition struct {
	Key, Selector, Label       string
	CompleteLabel, CancelLabel string
	Alternatives               []definition
	Limits
	Field, Assignee string
	Stages          []struct {
		Limits
		Key, Kind string
		records.ColumnRules
	}
	Transitions []struct {
		From, To               string
		Disabled               bool
		Required, Roles, Hooks []string
		Conditions             json.RawMessage
		Automations            []records.WorkflowBinding
		Effects                []struct {
			Field, Kind string
			Value       json.RawMessage
		}
	}
}

// Compile runs before schema publication and again when preparing a record
// model. The same catalog and settings supply both the graph and its guards.
func Compile(c *metadata.Catalog, defs metadata.Definitions) (map[string]*Model, error) {
	return CompileFor(c, defs, records.KanbanCapabilities{EntryConditions: true, ExitConditions: true, EntryAutomations: true, EntryRequired: true, ExitRequired: true, ExitAutomations: true})
}

// CompileFor binds only enabled predicates in the runtime model. The
// publication boundary validates authored metadata before it becomes active.
func CompileFor(c *metadata.Catalog, defs metadata.Definitions, policy records.KanbanCapabilities) (map[string]*Model, error) {
	models := map[string]*Model{}
	for _, object := range slices.Sorted(maps.Keys(defs.Objects)) {
		raw := defs.Objects[object].Settings["pipeline"]
		if raw == nil || defs.Objects[object].Inactive() {
			continue
		}
		m, err := compileModel(c, object, raw, policy)
		if err != nil {
			issue := metadata.InvalidSetting("invalid_pipeline", nil, err)
			return nil, metadata.AtObjectSource(object, metadata.AtSourcePath("/settings/pipeline", issue))
		}
		models[object] = m
	}
	return models, nil
}

func compileModel(c *metadata.Catalog, object string, raw json.RawMessage, policy records.KanbanCapabilities) (*Model, error) {
	var def definition
	if err := json.Unmarshal(raw, &def); err != nil {
		return nil, err
	}
	m, err := compileGraph(c, object, def, true, policy)
	if err != nil {
		return nil, err
	}
	if len(def.Alternatives) == 0 {
		if m.Selector != "" {
			return nil, errors.New("a pipeline selector requires additional graphs")
		}
		if m.Key == "" {
			m.Key = "main"
		}
		if !fieldtypes.ValidOption(m.Key) || def.Label != "" && strings.TrimSpace(def.Label) == "" {
			return nil, errors.New("invalid pipeline key or label")
		}
		m.Label = strings.TrimSpace(def.Label)
		return m, nil
	}
	if def.Label != "" {
		return nil, errors.New("a pipeline selector owns the graph labels")
	}
	f, _, ok := c.RecordField(object, m.Selector)
	if !ok || f.Type != "enum" || m.Selector == m.Field || string(f.Settings["allowCustomOptions"]) == "true" ||
		!records.WritableField(c, access.Principal{}, object, m.Selector, true) {
		return nil, errors.New("pipeline selector requires a separate fixed enum")
	}
	var key string
	if json.Unmarshal(f.Settings["defaultValue"], &key) != nil || key != m.Key {
		return nil, errors.New("selector default must identify the primary pipeline")
	}
	for _, alt := range def.Alternatives {
		alt.Field, alt.Selector = m.Field, m.Selector
		other, err := compileGraph(c, object, alt, false, policy)
		if err != nil {
			return nil, err
		}
		if m.Select(other.Key) != nil {
			return nil, errors.New("duplicate pipeline key")
		}
		m.Alternatives = append(m.Alternatives, other)
	}
	for _, graph := range m.Variants() {
		if graph.Key == "" {
			return nil, errors.New("missing pipeline key")
		}
		if _, err := records.DecodeDraftValues(c, access.Principal{}, records.Ref{Object: object}, map[string]any{m.Selector: graph.Key}, true); err != nil {
			return nil, fmt.Errorf("unknown pipeline selector option %q", graph.Key)
		}
	}
	return m, nil
}

func compileGraph(c *metadata.Catalog, object string, def definition, primary bool, policy records.KanbanCapabilities) (*Model, error) {
	f, _, ok := c.RecordField(object, def.Field)
	if !ok || !c.HasRecordObject(object) || object == "User" || object == "Role" || object == "Group" || f.Type != "enum" || !records.WritableField(c, access.Principal{}, object, def.Field, false) || string(f.Settings["allowCustomOptions"]) == "true" {
		return nil, errors.New("pipeline requires a writable enum with fixed options")
	}
	if def.Assignee != "" && !userField(c, object, def.Assignee) {
		return nil, errors.New("assignee must be a single User relation")
	}
	m := &Model{Key: def.Key, Selector: def.Selector, Limits: def.Limits, Field: def.Field, Assignee: def.Assignee, Stages: map[string]Stage{}}
	m.CompleteLabel, m.CancelLabel = strings.TrimSpace(def.CompleteLabel), strings.TrimSpace(def.CancelLabel)
	if def.CompleteLabel != "" && m.CompleteLabel == "" || def.CancelLabel != "" && m.CancelLabel == "" {
		return nil, errors.New("empty pipeline action label")
	}
	if m.PerAssignee > 0 && m.Assignee == "" {
		return nil, errors.New("missing assignee field")
	}
	kinds := map[string]int{}
	for _, s := range def.Stages {
		if _, found := m.Stages[s.Key]; found || s.PerAssignee > 0 && m.Assignee == "" {
			return nil, fmt.Errorf("duplicate stage or missing assignee for %q", s.Key)
		}
		if _, err := records.DecodeValues(c, access.Principal{}, object, map[string]any{m.Field: s.Key}, false); err != nil {
			return nil, fmt.Errorf("unknown or inactive stage option %q", s.Key)
		}
		stage := Stage{Limits: s.Limits, Kind: s.Kind}
		var err error
		stage.ColumnConditions, err = expressions.BindColumn(c, object, s.ColumnRules, policy)
		if err != nil {
			return nil, fmt.Errorf("stage %q: %w", s.Key, err)
		}
		switch s.Kind {
		case "start":
			m.Start = s.Key
		case "success":
			m.Success = s.Key
		case "failure":
			m.Failure = s.Key
		}
		kinds[s.Kind]++
		m.Stages[s.Key] = stage
		m.StageOrder = append(m.StageOrder, s.Key)
	}
	if kinds["start"] != 1 || kinds["success"] != 1 || kinds["failure"] > 1 {
		return nil, errors.New("expected one start, one success and at most one failure stage")
	}
	if m.Failure == "" {
		m.CancelLabel = ""
	}
	if value := f.Settings["defaultValue"]; primary && value != nil {
		var key string
		if json.Unmarshal(value, &key) != nil || key != m.Start {
			return nil, errors.New("stage default must be the start option")
		}
	}
	pairs := map[[2]string]bool{}
	for _, e := range def.Transitions {
		pair := [2]string{e.From, e.To}
		from, fromOK := m.Stages[e.From]
		to, toOK := m.Stages[e.To]
		if !fromOK || !toOK || e.From == e.To || pairs[pair] || from.Final() && to.Final() {
			return nil, fmt.Errorf("invalid or duplicate transition %q to %q", e.From, e.To)
		}
		pairs[pair] = true
		if err := expressions.ValidateRequired(c, object, e.Required); err != nil {
			return nil, err
		}
		conditions, err := expressions.BindColumnPredicate(c, object, e.Conditions)
		if err != nil {
			return nil, fmt.Errorf("transition %q to %q: %w", e.From, e.To, err)
		}
		edge := Transition{
			Action:        Action{From: e.From, To: e.To, Kind: transitionKind(from, to)},
			RouteRequired: e.Required, Conditions: conditions, Roles: e.Roles, Disabled: e.Disabled,
			Automations: e.Automations,
		}
		// Older graphs always scheduled hooks after a successful transition.
		for _, key := range e.Hooks {
			edge.Automations = append(edge.Automations, records.WorkflowBinding{Key: key, Phase: "after"})
		}
		for _, field := range slices.Concat(from.ExitRequired, edge.RouteRequired, to.Required) {
			if !slices.Contains(edge.Required, field) {
				edge.Required = append(edge.Required, field)
			}
		}
		if !uniqueKeys(e.Roles, records.ValidID) || !records.ValidWorkflowBindings(edge.Automations) {
			return nil, errors.New("expected unique role UUIDs and process keys")
		}
		used := map[string]bool{m.Field: true, m.Selector: true}
		for _, a := range e.Effects {
			if used[a.Field] {
				return nil, fmt.Errorf("conflicting effect on %q", a.Field)
			}
			used[a.Field] = true
			effect, err := compileEffect(c, object, a.Field, a.Kind, a.Value)
			if err != nil {
				return nil, fmt.Errorf("effect on %q: %w", a.Field, err)
			}
			edge.Effects = append(edge.Effects, effect)
		}
		m.Transitions = append(m.Transitions, edge)
	}
	// A reopen edge cannot make an otherwise unreachable terminal reachable.
	seen := map[string]bool{m.Start: true}
	for n := 0; n < len(seen); {
		n = len(seen)
		for _, e := range m.Transitions {
			if !e.Disabled && seen[e.From] && !m.Stages[e.From].Final() {
				seen[e.To] = true
			}
		}
	}
	if len(seen) != len(m.Stages) {
		return nil, errors.New("unreachable pipeline stage")
	}
	return m, nil
}

func transitionKind(from, to Stage) string {
	switch {
	case from.Final():
		return "reopen"
	case to.Kind == "success":
		return "complete"
	case to.Kind == "failure":
		return "cancel"
	default:
		return "move"
	}
}

func uniqueKeys(keys []string, valid func(string) bool) bool {
	seen := map[string]bool{}
	for _, key := range keys {
		if seen[key] || !valid(key) {
			return false
		}
		seen[key] = true
	}
	return true
}

func userField(c *metadata.Catalog, object, key string) bool {
	b, ok := c.RelationBinding(object, key)
	return ok && !b.Reversed && b.OwnerCardinality == "one" && b.TargetObject == "User" && records.WritableField(c, access.Principal{}, object, key, false)
}

func compileEffect(c *metadata.Catalog, object, field, kind string, raw json.RawMessage) (effect, error) {
	f, ft, ok := c.RecordField(object, field)
	if !ok || !records.WritableField(c, access.Principal{}, object, field, false) || (kind == "set") != (raw != nil) {
		return effect{}, records.ErrInvalid
	}
	a := effect{field: field, kind: kind, columns: map[string]any{}}
	switch kind {
	case "now":
		if f.Type != "datetime" {
			return effect{}, records.ErrInvalid
		}
		a.columns[field] = nil
		return a, nil
	case "actor":
		if !userField(c, object, field) {
			return effect{}, records.ErrInvalid
		}
		a.columns[field+"Id"] = nil
		return a, nil
	case "clear":
		for key := range ft.RecordInputKeys(field) {
			a.columns[key] = nil
		}
	case "set":
		var value any
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		if err := d.Decode(&value); err != nil || value == nil {
			return effect{}, records.ErrInvalid
		}
		keys := slices.Collect(ft.RecordInputKeys(field))
		if len(keys) == 1 {
			a.columns[keys[0]] = value
		} else {
			tuple, ok := value.(map[string]any)
			if !ok || len(tuple) != len(keys) {
				return effect{}, records.ErrInvalid
			}
			for _, attr := range ft.Attributes {
				if attr.Storage == "derived" {
					continue
				}
				member, ok := tuple[attr.Role]
				if !ok {
					return effect{}, records.ErrInvalid
				}
				a.columns[field+attr.Suffix] = member
			}
		}
	default:
		return effect{}, records.ErrInvalid
	}
	_, err := records.DecodeValues(c, access.Principal{}, object, a.columns, false)
	return a, err
}

func (e Transition) Allows(m *access.Membership) bool {
	if e.Disabled || m == nil {
		return false
	}
	return m.Administrator || len(e.Roles) == 0 || slices.ContainsFunc(e.Roles, func(id string) bool { return m.Roles[id] })
}

func (e Transition) EffectFields() []string {
	fields := make([]string, len(e.Effects))
	for i, a := range e.Effects {
		fields[i] = a.field
	}
	return fields
}

// Assignments is rebuilt for every serialization retry. Input cannot override
// the stage or a configured effect, even with an explicit null.
func (m *Model) Assignments(e Transition, input map[string]any, actor string, now time.Time) (map[string]any, error) {
	if _, ok := input[m.Field]; ok {
		return nil, records.ErrInvalid
	}
	values := map[string]any{m.Field: e.To}
	maps.Copy(values, input)
	for _, a := range e.Effects {
		for attr, value := range a.columns {
			if _, ok := values[attr]; ok {
				return nil, records.ErrInvalid
			}
			switch a.kind {
			case "actor":
				value = actor
			case "now":
				value = now.UTC().Format(time.RFC3339Nano)
			}
			values[attr] = value
		}
	}
	return values, nil
}
