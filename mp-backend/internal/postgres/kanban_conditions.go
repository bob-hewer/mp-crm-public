package postgres

import (
	"encoding/json"
	"errors"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

type columnChange struct {
	endpoint
	from, to         string
	pipeline         *pipelines.Model
	required         []string
	routeAutomations []records.WorkflowBinding
	expressions.ColumnConditions
}

// Capture only the grouping fields this graph writes. A nested graph (e.g.
// sequential import) needs its own boundary, not the first journal baseline
// in the surrounding transaction. Draft previews follow the same plan.
func (g *recordGraph) columnChanges(graph *records.Graph) ([]columnChange, error) {
	t := g.t
	prior := map[string]*pendingChange{}
	var changes []columnChange
	for _, rec := range graph.Records() {
		ref := rec.Ref()
		id := ref.ID
		if t.pipelines[ref.Object] == nil && len(t.columns[ref.Object]) == 0 {
			continue
		}
		values := rec.Assignments()
		if m := t.pipelines[ref.Object]; m != nil {
			if rec.IsDraft() {
				if m.Selector != "" {
					selected, _ := values[m.Selector].(string)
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
			value, assigned := values[field]
			if !assigned {
				continue
			}
			to, _ := value.(string)
			changes = append(changes, columnChange{endpoint: endpoint{ref, field}, to: to})
			if !rec.IsDraft() {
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
			change.bind(m.Stages[change.from].ColumnConditions, m.Stages[change.to].ColumnConditions)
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
			change.bind(options[change.from], options[change.to])
		}
		if change.pipeline != nil && g.transition != nil && change.anchor == g.root {
			for _, key := range g.transition.Hooks {
				change.routeAutomations = append(change.routeAutomations, records.WorkflowBinding{Key: key, Phase: "after"})
			}
		}
		if !change.Empty() || len(change.required) > 0 || len(change.routeAutomations) > 0 {
			result = append(result, change)
		}
	}

	if t.kanban.EntryConditions || t.kanban.ExitConditions || t.kanban.EntryAutomations || t.kanban.ExitAutomations {
		var stages []columnChange
		for _, rec := range graph.Records() {
			if rec.Ref().Object != "Task" || !rec.IsAssigned("stageId") {
				continue
			}
			ep := endpoint{rec.Ref(), "stage"}
			to, _ := rec.Assignments()["stageId"].(string)
			var from string
			if !rec.IsDraft() {
				prior, err := g.baseline(ep)
				if err != nil {
					return nil, err
				}
				if len(prior) > 0 {
					from = prior[0].ID
				}
			}
			if from != to {
				stages = append(stages, columnChange{endpoint: ep, from: from, to: to})
			}
		}
		if len(stages) > 0 {
			bound, err := t.bindTaskColumns(stages)
			if err != nil {
				return nil, err
			}
			result = append(result, bound...)
		}
	}
	return result, nil
}

func (change *columnChange) bind(from, to expressions.ColumnConditions) {
	change.Exit, change.Entry = from.Exit, to.Entry
	change.ExitAutomations, change.EntryAutomations = from.ExitAutomations, to.EntryAutomations
}

func (in *ruleInputs) checkColumns(changes []columnChange) error {
	if len(changes) == 0 {
		return nil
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
	return in.checkColumns(g.columns)
}

func (in *ruleInputs) checkColumn(change columnChange) error {
	ref, field := change.anchor, change.field
	prefix := "kanban_"
	if change.pipeline != nil {
		prefix = "pipeline_"
	}
	var issues []error
	for _, key := range change.required {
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
