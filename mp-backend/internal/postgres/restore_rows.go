package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func (t *recordTx) insertArchiveRows(rows []transfer.ArchiveRow, roles bool) error {
	var err error
	rows = slices.DeleteFunc(slices.Clone(rows), func(row transfer.ArchiveRow) bool { return (row.Ref.Object == "Role") != roles })
	graph := t.newGraph(records.Ref{})
	known := map[string]string{t.actor.SubjectID: "User", access.SystemUserID: "User", metadata.GeneralRoleID: "Role"}
	ids, objects := []string{}, []string{}
	for _, row := range rows {
		if known[row.Ref.ID] != "" {
			return records.ErrConflict
		}
		known[row.Ref.ID] = row.Ref.Object
		ids = append(ids, row.Ref.ID)
		objects = append(objects, row.Ref.Object)
	}
	if len(ids) > 0 {
		if _, err = t.Exec(t.ctx, insertRecordIdentities, ids, objects); err != nil {
			return err
		}
	}
	for chunk := range slices.Chunk(rows, records.MaxRequestRecords) {
		batch := new(pgx.Batch)
		for _, row := range chunk {
			n := &plannedRecord{ref: row.Ref, create: true, trashed: row.Deleted != nil, data: row.Data}
			if err = graph.queueScalars(batch, n); err != nil {
				return err
			}
		}
		if err = t.SendBatch(t.ctx, batch).Close(); err != nil {
			return fmt.Errorf("restore rows: %w", err)
		}
	}
	return nil
}

func (t *recordTx) restoreRows(plan *transfer.RestorePlan, rows []transfer.ArchiveRow) error {
	graph := t.newGraph(records.Ref{})
	known := map[string]string{t.actor.SubjectID: "User", access.SystemUserID: "User", metadata.GeneralRoleID: "Role"}
	for _, row := range rows {
		if known[row.Ref.ID] != "" {
			return records.ErrConflict
		}
		known[row.Ref.ID] = row.Ref.Object
	}
	err := t.insertArchiveRows(rows, false)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if err = t.restoreEnvelope(row, known); err != nil {
			return err
		}
		for field, targets := range row.Data.Relations {
			for _, dst := range targets {
				if err = graph.restoreEdge(known, row.Ref, field, dst); err != nil {
					return err
				}
			}
		}
		if row.Deleted != nil {
			continue
		}
		switch row.Ref.Object {
		case "Booking", "Occupancy":
			// PreparePlanning has already assembled these rows into reservations.
			// Authorize only those IDs for the native final-graph checks.
			if t.reservationWrites == nil {
				t.reservationWrites = map[string]bool{}
			}
			t.reservationWrites[row.Ref.ID] = true
			fallthrough
		case "Task", "TaskList", "TaskBoard", "TaskType", "PlanningResource", "ResourceWorkingHours":
			t.trackChange(row.Ref).Action = "create"
		}
	}
	for task, links := range plan.Contexts {
		for _, link := range links {
			if known[link.ID] != link.Object {
				return transfer.SectionError("legacy_relation")
			}
			if _, err := t.Exec(t.ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) VALUES ($1,$2)", task, link.ID); err != nil {
				return err
			}
		}
	}
	for _, link := range plan.Memberships {
		if err = graph.restoreEdge(known, link.Anchor, link.Field, link.Target); err != nil {
			return err
		}
	}
	for _, ep := range sortedEndpoints(graph.single) {
		if err = graph.writeFK(ep, graph.single[ep], ep); err != nil {
			return err
		}
	}
	if err = graph.writeEdges(); err != nil {
		return err
	}
	// Validate the installed links without flushing command history. A
	// historical row must not trigger assignments, workflows or webhooks.
	if err := t.validateTaskGraph(true); err != nil {
		return err
	}
	if err := t.validateResourceTasks(true); err != nil {
		if errors.Is(err, records.ErrConflict) || errors.Is(err, records.ErrInvalid) {
			return transfer.SectionError("legacy_planning")
		}
		return err
	}
	t.reservationWrites = nil
	if err = t.restoreCredentials(plan); err != nil {
		return err
	}
	if err = t.restoreCounters(plan); err != nil {
		return err
	}
	actors := make(map[string]string, len(plan.TaskTimers))
	for _, row := range rows {
		task := row.Ref.ID
		timer, ok := plan.TaskTimers[task]
		if !ok || row.Ref.Object != "Task" || row.Deleted != nil {
			continue
		}
		if _, ok := plan.Accounts[timer.Actor]; !ok && timer.Actor != t.actor.SubjectID {
			return transfer.SectionError("legacy_account")
		}
		if _, err := t.Exec(t.ctx, "INSERT INTO "+taskState+" (id,generation,series,ordinal,anchor_at) VALUES($1,0,$2,$3,$4)", task, timer.Series, timer.Ordinal, timer.Anchor); err != nil {
			return recordError(err)
		}
		// Retain the original cursor but never arm an old closed task.
		if status := row.Data.Columns["status"]; status == "open" || status == "in_progress" {
			actors[task] = timer.Actor
		}
	}
	return t.scheduleTaskChanges(false, actors)
}

// Resolve aliases against the accepted graph, never against table names or
// class names supplied by a ZIP. Both directions describe the same edge.
func (g *recordGraph) restoreEdge(known map[string]string, src records.Ref, field string, dst records.Ref) error {
	binding, ok := g.t.cat.RelationBinding(src.Object, field)
	if !ok || known[src.ID] != src.Object || known[dst.ID] != dst.Object || !slices.Contains(g.t.cat.RelationTargets(src.Object, field), dst.Object) {
		return transfer.SectionError("legacy_relation")
	}
	if binding.Reversed {
		src, dst = dst, src
	}
	ep := endpoint{src, binding.OwnerField}
	if binding.OwnerCardinality == "one" || binding.OwnerCardinality == "parent" {
		if prior := g.single[ep]; prior.ID != "" && prior != dst {
			return transfer.SectionError("legacy_relation")
		}
		g.single[ep] = dst
	} else if !g.planEdge(edge{ep, dst}, true) {
		return transfer.SectionError("legacy_relation")
	}
	return nil
}

func (t *recordTx) restoreEnvelope(row transfer.ArchiveRow, known map[string]string) error {
	if row.CreatedBy != "" && known[row.CreatedBy] != "User" || row.UpdatedBy != "" && known[row.UpdatedBy] != "User" {
		return transfer.SectionError("legacy_record")
	}
	if row.Deleted != nil || row.Version > 1 {
		if _, err := t.Exec(t.ctx, "UPDATE "+lifecycle+" SET version=$2,deleted_at=$3 WHERE id=$1", row.Ref.ID, row.Version, row.Deleted); err != nil {
			return err
		}
	}
	_, err := t.Exec(t.ctx, "UPDATE "+objectTable(row.Ref.Object)+" SET "+
		attr("createdAt")+"=coalesce($2,"+attr("createdAt")+"),"+
		attr("updatedAt")+"=coalesce($3,"+attr("updatedAt")+"),"+
		attr("createdById")+"=coalesce(nullif($4,'')::uuid,"+attr("createdById")+"),"+
		attr("updatedById")+"=coalesce(nullif($5,'')::uuid,"+attr("updatedById")+") WHERE id=$1",
		row.Ref.ID, row.Created, row.Updated, row.CreatedBy, row.UpdatedBy)
	return err
}

func (t *recordTx) restoreCredentials(plan *transfer.RestorePlan) error {
	if plan.AdministratorName != "" {
		tag, err := t.Exec(t.ctx, "UPDATE "+accountUsers+" SET "+attr("name")+"=$2 WHERE id=$1", t.actor.SubjectID, plan.AdministratorName)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
	}
	for id, a := range plan.Accounts {
		if id == t.actor.SubjectID || id == access.SystemUserID || !iam.SupportedVerifier(a.Verifier) {
			return transfer.SectionError("legacy_account")
		}
		email := ""
		if a.Email != "" {
			normalized, err := iam.NormalizeLogin(a.Email)
			if err != nil {
				return transfer.SectionError("legacy_account")
			}
			email = normalized
		}
		if _, err := t.Exec(t.ctx, "INSERT INTO "+accountCredentials+"(user_id,verifier,email,blocked_at) VALUES ($1,$2,nullif($3,''),$4)", id, a.Verifier, email, a.Blocked); err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) restoreCounters(plan *transfer.RestorePlan) error {
	raw := plan.Sections["counters"]
	if raw == nil {
		return nil
	}
	// The original writer used one untitled count per object. Later writers
	// replaced it with per-field number ranges without changing ZIP version.
	var counters map[string]map[string]json.RawMessage
	bad := transfer.SectionError("legacy_counter")
	if json.Unmarshal(raw, &counters) != nil || counters == nil {
		return bad
	}
	generators := generatorPlan(t.cat)
	for obj, fields := range counters {
		if !t.cat.HasRecordObject(transfer.DestinationObject(obj)) {
			return bad
		}
		for key, data := range fields {
			dest, field := transfer.DestinationObject(obj), key
			var high int64
			var start int64 = 1
			if key == "count" && len(fields) == 1 && len(data) > 0 && data[0] != '{' {
				if string(data) == "null" || json.Unmarshal(data, &high) != nil {
					return bad
				}
				// Reserved names cannot collide with an authored field. Keep the two
				// old resource sequences separate even though their rows now coexist.
				dest, field = obj, "$untitled"
			} else {
				var counter struct {
					Last     *int64 `json:"last_value"`
					End      int64  `json:"reserved_end"`
					Backfill int64  `json:"last_backfill_value"`
				}
				if json.Unmarshal(data, &counter) != nil || counter.Last == nil {
					return bad
				}
				g, ok := findGenerator(generators[dest], key)
				if !ok || g.kind == "uuid" {
					return bad
				}
				high = max(*counter.Last, counter.Backfill, counter.End)
				start = g.start
			}
			if high < 0 || high > 9007199254740991 {
				return bad
			}
			if _, err := t.Exec(t.ctx, "INSERT INTO "+numberCounters+" AS n(object_key,field_key,next_value) VALUES($1,$2,$3) ON CONFLICT(object_key,field_key) DO UPDATE SET next_value=greatest(n.next_value,excluded.next_value)", dest, field, max(start, high+1)); err != nil {
				return err
			}
		}
	}
	return nil
}
