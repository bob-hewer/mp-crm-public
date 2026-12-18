package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/workflows"
)

// Older imports emitted a private process for each copy of an iteration.
// Require both provenance (a foreach call, including an old publication) and
// the exact generated signature. Never fold ordinary subprocesses, or update
// executable versions underneath runs that already reference them.
func migrateWorkflowLoops(ctx context.Context, tx pgx.Tx) error {
	rows, err := tx.Query(ctx, `SELECT key,draft FROM `+workflowDrafts+` d
 WHERE deleted_at IS NULL AND revision=1 AND key ~ '^loop[0-9a-f]{32}$'
 AND draft->>'scope'='object' AND draft->>'label'='Для каждого'
 AND NOT draft ?| ARRAY['trigger','compensation','placements','suppressTriggers']
 AND (EXISTS (SELECT 1 FROM `+workflowVersions+` v, jsonb_each(v.definition->'nodes') n
 WHERE v.bindings ? d.key AND n.value->>'kind'='foreach' AND n.value->>'process'=d.key)
 OR EXISTS(SELECT 1 FROM `+workflowDrafts+` p, jsonb_each(p.draft->'nodes') n
 WHERE n.value->>'kind'='foreach' AND n.value->>'process'=d.key))`)
	if err != nil {
		return err
	}
	type item struct {
		key string
		d   workflows.Definition
	}
	read := func(r pgx.CollectableRow) (item, error) {
		var i item
		err := r.Scan(&i.key, &i.d)
		return i, err
	}
	helpers, err := pgx.CollectRows(rows, read)
	if err != nil || len(helpers) == 0 {
		return err
	}
	bodies := map[string]workflows.Definition{}
	for _, h := range helpers {
		item, parent := h.d.Parameters["item"], h.d.Parameters["parentId"]
		if len(h.d.Parameters) == 2 && item.Required && parent.Required && item.Kind == "uuid" && parent.Kind == "uuid" {
			bodies[h.key] = h.d
		}
	}
	if len(bodies) == 0 {
		return nil
	}
	rows, err = tx.Query(ctx, `SELECT key,draft FROM `+workflowDrafts+`
 WHERE deleted_at IS NULL AND (draft->'nodes' @? '$.**.process' OR draft ? 'compensation') FOR UPDATE`)
	if err != nil {
		return err
	}
	parents, err := pgx.CollectRows(rows, read)
	if err != nil {
		return err
	}
	keep := map[string]bool{}
	for _, p := range parents {
		original := p.d
		p.d.Nodes = maps.Clone(original.Nodes)
		if inlineImportedLoops(&p.d, bodies) {
			data, err := json.Marshal(p.d)
			if err != nil {
				return err
			}
			if len(data) > workflows.MaxBytes || p.d.ValidateDraft() != nil {
				// An unusually large or incomplete process remains editable as it was.
				p.d = original
			} else if _, err = tx.Exec(ctx, "UPDATE "+workflowDrafts+" SET draft=$2,revision=revision+1 WHERE key=$1", p.key, data); err != nil {
				return err
			}
		}
		keep[p.d.Compensation] = true
		for _, n := range p.d.ExecutionNodes() {
			keep[n.Process] = true
		}
	}
	for key := range bodies {
		if keep[key] {
			continue
		}
		// Pinned versions remain accessible by (key, version) for resume/history.
		if _, err = tx.Exec(ctx, "UPDATE "+workflowDrafts+" SET active=0,deleted_at=now(),revision=revision+1 WHERE key=$1 AND revision=1", key); err != nil {
			return err
		}
	}
	return nil
}

func inlineImportedLoops(d *workflows.Definition, helpers map[string]workflows.Definition) bool {
	used := d.ExecutionNodes()
	fresh := func(prefix string) string {
		for i := 1; ; i++ {
			key := fmt.Sprintf("%s%d", prefix, i)
			if _, exists := used[key]; !exists {
				used[key] = workflows.Node{}
				return key
			}
		}
	}
	changed := false
	for _, key := range slices.Sorted(maps.Keys(d.Nodes)) {
		n := d.Nodes[key]
		body, ok := helpers[n.Process]
		if !ok || n.Kind != "foreach" || n.Body != nil || body.Object != d.Object || len(n.With) != 2 ||
			n.With["item"].Ref != "loop.item" || n.With["parentId"].Ref != "context.id" {
			continue
		}
		graph, ok := importedLoopBody(body, fresh)
		if !ok {
			continue
		}
		n.Body, n.Process, n.With = graph, "", nil
		d.Nodes[key] = n
		changed = true
	}
	if changed {
		// The importer emitted the synthetic finish only in published plans.
		finish := ""
		end := func() string {
			if finish == "" {
				finish = fresh("finish")
			}
			return finish
		}
		for id, n := range d.Nodes {
			if n.Kind != "end" && n.Next == "" && n.Task.Decision != "reject" {
				n.Next = end()
			}
			if (n.Kind == "condition" || n.Kind == "approval") && n.Else == "" && n.Task.Decision != "approve" {
				n.Else = end()
			}
			d.Nodes[id] = n
		}
		if finish != "" {
			d.Nodes[finish] = workflows.Node{Kind: "end"}
		}
	}
	return changed
}

// Match quoted strings as a unit so a reference-looking literal inside a
// formula stays byte-for-byte identical. Literal bindings are never rewritten.
var importedReference = regexp.MustCompile(`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\{[a-z][A-Za-z0-9.]*\}`)

func importedLoopBody(body workflows.Definition, fresh func(string) string) (*workflows.Graph, bool) {
	names := map[string]string{}
	for _, id := range slices.Sorted(maps.Keys(body.Nodes)) {
		n := body.Nodes[id]
		switch n.Kind {
		case "command", "compound-command", "read", "condition", "end", "wait":
		default:
			return nil, false
		}
		if n.Query != nil || n.Condition != nil || n.Result.Ref != "" || n.Result.Expression != "" || n.Result.Literal != nil {
			return nil, false
		}
		names[id] = fresh("iteration")
	}
	if names[body.Start] == "" {
		return nil, false
	}
	translate := func(ref string) string {
		switch ref {
		case "input.item":
			return "loop.item"
		case "input.parentId":
			return "context.id"
		}
		if key, field, ok := strings.Cut(ref, "."); ok && names[key] != "" {
			return names[key] + "." + field
		}
		return ref
	}
	bind := func(b workflows.Binding) workflows.Binding {
		b.Ref = translate(b.Ref)
		b.Expression = importedReference.ReplaceAllStringFunc(b.Expression, func(token string) string {
			if token[0] != '{' {
				return token
			}
			return "{" + translate(token[1:len(token)-1]) + "}"
		})
		return b
	}
	out := &workflows.Graph{Start: names[body.Start], Nodes: map[string]workflows.Node{}}
	for key, n := range body.Nodes {
		if n.Next != "" && names[n.Next] == "" || n.Else != "" && names[n.Else] == "" {
			return nil, false
		}
		n.Next, n.Else = names[n.Next], names[n.Else]
		n.ID, n.Test = bind(n.ID), bind(n.Test)
		n.Commands = slices.Clone(n.Commands)
		for i := range n.Commands {
			c := &n.Commands[i]
			if c.TaskSource != nil || c.MoveResponsible != nil {
				return nil, false
			}
			c.ID, c.Version, c.TargetID = bind(c.ID), bind(c.Version), bind(c.TargetID)
			c.Values = maps.Clone(c.Values)
			for field, v := range c.Values {
				c.Values[field] = bind(v)
			}
		}
		out.Nodes[names[key]] = n
	}
	return out, true
}
