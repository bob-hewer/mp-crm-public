package postgres

import (
	"encoding/json"
	"errors"
	"slices"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

type columnChange struct {
	endpoint
	from, to string
	pipeline *pipelines.Model
	required []string
	expressions.ColumnConditions
}

// Capture only the grouping fields this graph writes. A nested graph (e.g.
// sequential import) needs its own boundary, not the first journal baseline
// in the surrounding transaction. Draft previews follow the same plan.
func (g *recordGraph) columnChanges() ([]columnChange, error) {
	t := g.t
	prior := map[string]*pendingChange{}
	var changes []columnChange
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		ref := node.ref
		if m := t.pipelines[ref.Object]; m != nil {
			if node.create {
				if m.Selector != "" {
					selected, _ := node.data.Columns[m.Selector].(string)
					m = m.Select(selected)
					if m == nil {
						return nil, records.ErrInvalid
					}
				}
				changes = append(changes, columnChange{endpoint: endpoint{ref, m.Field}, pipeline: m, to: m.Start, required: m.Stages[m.Start].Required})
			} else if e := g.transition; e != nil && ref == g.root {
				changes = append(changes, columnChange{endpoint: endpoint{ref, m.Field}, pipeline: g.transitionGraph, from: e.From, to: e.To, required: e.Required})
			}
		}
		for _, field := range sortedKeys(t.columns[ref.Object]) {
			value, assigned := node.data.Columns[field]
			if !assigned {
				continue
			}
			to, _ := value.(string)
			changes = append(changes, columnChange{endpoint: endpoint{ref, field}, to: to})
			if !node.create {
				if prior[id] == nil {
					prior[id] = &pendingChange{Object: ref.Object, After: historyValues{Columns: map[string]json.RawMessage{}}}
				}
				prior[id].After.Columns[field] = nil
			}
		}
	}
	if err := t.historyColumns(prior, false); err != nil {
		return nil, err
	}
	result := changes[:0]
	for _, change := range changes {
		if m := change.pipeline; m != nil {
			change.Exit = m.Stages[change.from].Exit
			change.Entry = m.Stages[change.to].Entry
		} else {
			if row := prior[change.anchor.ID]; row != nil {
				if raw := row.After.Columns[change.field]; raw != nil {
					if err := json.Unmarshal(raw, &change.from); err != nil {
						return nil, err
					}
				}
			}
			if change.from == change.to {
				continue
			}
			options := t.columns[change.anchor.Object][change.field]
			change.DisabledTargets = options[change.from].DisabledTargets
			change.Exit = options[change.from].Exit
			change.Entry = options[change.to].Entry
			change.required = slices.Concat(options[change.from].ExitRequired, options[change.to].Required)
		}
		if change.DisabledTargets[change.to] || change.Exit != nil || change.Entry != nil || len(change.required) > 0 {
			result = append(result, change)
		}
	}
	if t.kanban.EntryConditions || t.kanban.ExitConditions || t.kanban.Transitions {
		tasks, err := t.taskColumnChanges(g.taskColumnEdits())
		if err != nil {
			return nil, err
		}
		result = append(result, tasks...)
	}
	return result, nil
}

// Keep permission and storage failures opaque. A single field can be
// required by multiple columns and an independent dynamic rule at once.
func combineRequirements(independent, columns error) error {
	if independent == nil && columns == nil {
		return nil
	}
	combined := errors.Join(independent, columns)
	issues := records.ValidationIssues(combined)
	if len(issues) < 2 {
		return combined
	}
	missing := map[endpoint]*records.FieldError{}
	var result []error
	for i := range issues {
		issue := &issues[i]
		if issue.Code == "required" {
			ep := endpoint{records.Ref{Object: issue.Object, ID: issue.ID}, issue.Field}
			if first := missing[ep]; first != nil {
				for _, cause := range issue.CausedBy {
					if !slices.Contains(first.CausedBy, cause) {
						first.CausedBy = append(first.CausedBy, cause)
					}
				}
				continue
			}
			missing[ep] = issue
		}
		result = append(result, issue)
	}
	return errors.Join(result...)
}

func (in *ruleInputs) checkColumns(changes []columnChange) error {
	if len(changes) == 0 {
		return nil
	}
	var taskStages []columnChange
	regular := changes[:0]
	for _, change := range changes {
		if change.anchor.Object == "Task" && change.field == "stage" {
			taskStages = append(taskStages, change)
		} else {
			regular = append(regular, change)
		}
	}
	if len(taskStages) > 0 {
		bound, err := in.t.bindTaskColumns(taskStages)
		if err != nil {
			return err
		}
		changes = append(regular, bound...)
		if len(changes) == 0 {
			return nil
		}
	}
	refs := make([]records.Ref, len(changes))
	for i, change := range changes {
		refs[i] = change.anchor
	}
	if err := in.load(refs); err != nil {
		return err
	}
	var issues []error
	for _, change := range changes {
		if !in.fieldReadable(change.anchor, change.field) {
			return records.ErrForbidden
		}
		if change.DisabledTargets[change.to] {
			return fieldIssue(change.endpoint, "kanban_transition")
		}
		if err := in.checkColumn(change); err != nil {
			if len(records.ValidationIssues(err)) == 0 {
				return err
			}
			issues = append(issues, err)
		}
	}
	return errors.Join(issues...)
}

// Imported drafts may precede publication of their own tables. Project
// decoded data directly, without running a relation or uniqueness SQL plan.
func (g *recordGraph) previewImport(graph *records.Graph) error {
	graph, err := g.planGraphNodes(graph)
	if err != nil {
		return err
	}
	for _, rec := range graph.Records() {
		ref := rec.Ref()
		data := g.nodes[ref.ID].data
		if err := rec.Assign(data.Columns); err != nil {
			return err
		}
		if ref.Object == "Task" && len(data.Relations["stage"]) == 1 {
			g.single[endpoint{ref, "stage"}] = data.Relations["stage"][0]
		}
	}
	return g.previewColumns(g.t.ruleInputs(graph))
}

func (g *recordGraph) previewColumns(in *ruleInputs) error {
	changes, err := g.columnChanges()
	if err != nil {
		return err
	}
	return in.checkColumns(changes)
}

func (in *ruleInputs) checkColumn(change columnChange) error {
	ref, field := change.anchor, change.field
	prefix := "kanban_"
	if change.pipeline != nil {
		prefix = "pipeline_"
	}
	var issues []error
	seen := map[string]bool{}
	for _, key := range change.required {
		if seen[key] {
			continue
		}
		seen[key] = true
		if !in.fieldReadable(ref, key) {
			return records.ErrForbidden
		}
		var present bool
		if _, relation := in.t.cat.RelationBinding(ref.Object, key); relation {
			links, err := in.links(ref, key)
			if err != nil {
				return err
			}
			present = len(links) != 0
		} else {
			value, readable, err := records.ReadFieldValue(in.t.cat, ref.Object, key, in.values[ref])
			if err != nil {
				return err
			}
			if !readable {
				return records.ErrForbidden
			}
			present = !value.Empty()
		}
		if !present {
			issues = append(issues, &records.FieldError{Object: ref.Object, ID: ref.ID, Field: key, Code: "required", CausedBy: []records.IssueCause{{Object: ref.Object, ID: ref.ID, Field: field, Action: "update"}}})
		}
	}
	for _, check := range []struct {
		predicate *expressions.Predicate
		code      string
	}{{change.Exit, prefix + "exit"}, {change.Entry, prefix + "entry"}} {
		if check.predicate == nil {
			continue
		}
		ok, err := in.match(ref, records.Ref{}, check.predicate)
		if err != nil {
			return err
		}
		if !ok {
			issues = append(issues, fieldIssue(endpoint{ref, field}, check.code))
		}
	}
	return errors.Join(issues...)
}
