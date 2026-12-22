package postgres

import (
	"maps"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type columnWorkflow struct {
	ref     records.Ref
	process process
	frame   workflows.Frame
	phase   string
}

// Plan the actual change once after placement and defaults. Prepare a private
// copy before the ordinary decoder validates required fields and permissions.
func (g *recordGraph) prepareColumns(input *records.Graph) (*records.Graph, error) {
	changes, err := g.columnChanges(input)
	if err != nil {
		return nil, err
	}
	g.columns = changes
	t := g.t
	if t.suppressWorkflows || t.workflowDepth >= workflows.MaxDepth {
		return input, nil
	}
	graph := input
	type start struct {
		ref records.Ref
		key string
	}
	seen := map[start]string{}
	sources := map[string]process{}
	for _, change := range changes {
		if change.DisabledTargets[change.to] {
			continue
		}
		bindings := slices.Concat(change.ExitAutomations, change.routeAutomations, change.EntryAutomations)
		if len(bindings) == 0 {
			continue
		}
		ref := change.anchor
		rec, _ := input.Lookup(ref)
		if err := t.checkWorkflowColumn(rec, change); err != nil {
			return nil, err
		}
		for _, binding := range bindings {
			id := start{ref, binding.Key}
			if previous := seen[id]; previous != "" {
				if previous != binding.Phase {
					return nil, records.ErrConflict
				}
				continue
			}
			seen[id] = binding.Phase
			d, found := sources[binding.Key]
			if !found {
				d, err = t.columnProcess(binding.Key)
				if err != nil {
					return nil, err
				}
				sources[binding.Key] = d
			}
			if d.Object != ref.Object {
				return nil, records.ErrConflict
			}
			f := d.InitialFrame()
			if err := d.Parameters.Bind(f, "input", nil); err != nil {
				return nil, err
			}
			f.Put("context.id", "uuid", ref.ID)
			f.Put("context.from", "text", change.from)
			f.Put("context.to", "text", change.to)
			g.columnWorkflows = append(g.columnWorkflows, columnWorkflow{ref, d, f, binding.Phase})
			if binding.Phase != "before" {
				continue
			}
			if graph == input {
				graph = input.Clone()
			}
			target, _ := graph.Lookup(ref)
			f.Put("context.actor", "uuid", t.actor.SubjectID)
			f.Put("context.version", "integer", target.Version())
			if !t.canPrepare(d.Definition) {
				return nil, records.ErrConflict
			}
			values, err := d.Prepare(t.cat, f)
			if err != nil {
				return nil, err
			}
			if err := target.Assign(values); err != nil {
				return nil, err
			}
		}
	}
	return graph, nil
}

// A preparation cannot redirect its own transition or bypass another
// column's guards by changing its grouping key after the plan is frozen.
func (t *recordTx) canPrepare(d workflows.Definition) bool {
	cmd, ok := d.Preparation()
	if !ok {
		return false
	}
	m := t.pipelines[d.Object]
	for key := range cmd.Values {
		if t.columns[d.Object][key] != nil || m != nil && (key == m.Selector || key == m.Field) {
			return false
		}
	}
	return true
}

// A process may copy context.from or context.to into a visible field. Check
// the original placement too, before resolving any process or exposing errors.
func (t *recordTx) checkWorkflowColumn(rec *records.Record, change columnChange) error {
	attr := change.field
	if change.anchor.Object == "Task" && change.field == "stage" {
		attr = "stageId"
		var ids []string
		for _, id := range []string{change.from, change.to} {
			if id != "" {
				ids = append(ids, id)
			}
		}
		if err := t.planningRead("TaskStage", ids, "boardId", "outcome"); err != nil {
			return err
		}
	}
	if !rec.IsDraft() {
		return t.planningRead(change.anchor.Object, []string{change.anchor.ID}, attr)
	}
	return nil
}

// Even a single-field preview must validate every value supplied by
// preparation. Leave the caller's selection unchanged for later edits.
func (g *recordGraph) previewSelection(ref records.Ref, selected map[string]any) map[string]any {
	var extended map[string]any
	for _, hook := range g.columnWorkflows {
		if hook.ref != ref || hook.phase != "before" {
			continue
		}
		if extended == nil {
			extended = map[string]any{}
			maps.Copy(extended, selected)
		}
		cmd, _ := hook.process.Preparation()
		for key := range cmd.Values {
			extended[key] = nil
		}
	}
	if extended != nil {
		return extended
	}
	return selected
}

func (g *recordGraph) preparedSelection(graph *records.Graph, selected map[records.Ref]map[string]any) map[records.Ref]map[string]any {
	extended := maps.Clone(selected)
	for _, node := range graph.Records() {
		ref := node.Ref()
		extended[ref] = g.previewSelection(ref, selected[ref])
	}
	return extended
}
