package postgres

import (
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

// An offset can put a child before its root. Resolve only missing parents,
// one batch per level, using the same filtered selection and field rules.
// Never add an ancestor's ID or values to the response.
func (t *recordTx) taskTreeSections(plan selection, page *tasks.Page) error {
	type node struct {
		parent string
		closed bool
	}
	nodes := make(map[string]node, len(page.Items))
	add := func(row records.Row) {
		parent, _ := row.Values["parentTaskId"].(string)
		visibleParent := row.RuleStates["parentTask"].Visible
		link, linked := row.RelationAccess["parentTask"]
		if visibleParent != nil && !*visibleParent || linked && !link.CanOpen {
			// An ordinary reference can retain a caption without a target.
			// The task tree must not disclose even that ancestor caption.
			delete(row.Values, "parentTaskName")
			delete(row.Values, "parentTaskId")
			parent = ""
		}
		status := row.Values["status"]
		visible := row.RuleStates["status"].Visible
		nodes[row.ID] = node{parent, (visible == nil || *visible) && (status == "completed" || status == "cancelled")}
	}
	for _, row := range page.Items {
		add(row)
	}
	outside := make(map[string]string)
	for id, n := range nodes {
		if _, loaded := nodes[n.parent]; !loaded && n.parent != "" {
			outside[id] = n.parent
		}
	}
	if len(outside) == 0 {
		return nil
	}
	plan.fields = map[string]bool{"parentTask": true, "status": true}
	plan.liveRules, plan.taskOutcome, plan.includeAvatar, plan.includeCover = nil, false, new(false), false
	t.enableLiveRules("Task", &plan)
	visited := make(map[string]bool)
	for rows := page.Items; len(rows) > 0; {
		var ids []string
		for _, row := range rows {
			id := nodes[row.ID].parent
			if _, loaded := nodes[id]; id != "" && !loaded && !visited[id] {
				visited[id] = true
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			break
		}
		batch := plan
		batch.args = slices.Clone(plan.args)
		batch.from += " AND o.id=ANY(" + addArg(&batch.args, ids) + "::text[]::uuid[])"
		var err error
		rows, err = t.loadSelection("Task", &batch, false)
		if err != nil {
			return err
		}
		for _, row := range rows {
			add(row)
		}
	}
	page.TreeSections = make(map[string]bool)
	for id, parent := range outside {
		for depth := 0; depth < len(nodes); depth++ {
			n, ok := nodes[parent]
			if !ok {
				break
			}
			page.TreeSections[id] = n.closed
			parent = n.parent
		}
	}
	return nil
}
