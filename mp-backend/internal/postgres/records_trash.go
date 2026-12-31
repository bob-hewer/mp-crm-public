package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/utils/jsonutil"
)

// A damaged or partially restored lifecycle must not silently release a key
// for an active row. Verify under the publication lock, never per record read.
func verifyTrashMarkers(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	batch := new(pgx.Batch)
	for object := range c.RecordObjects() {
		if !schema.HasTrashMarker(object) {
			continue
		}
		batch.Queue("SELECT EXISTS (SELECT FROM " + objectTable(object) + " o LEFT JOIN " + lifecycle + " l USING(id) WHERE l.id IS NULL OR o." + schema.TrashColumn + " IS DISTINCT FROM CASE WHEN l.deleted_at IS NOT NULL THEN TRUE END)")
	}
	if batch.Len() == 0 {
		return nil
	}
	results := tx.SendBatch(ctx, batch)
	defer results.Close()
	for range batch.Len() {
		var mismatch bool
		if err := results.QueryRow().Scan(&mismatch); err != nil {
			return err
		}
		if mismatch {
			return errors.New("unique index membership differs from record lifecycle")
		}
	}
	return results.Close()
}

var _ records.TrashRepository = (*RecordRepository)(nil)

func (r *RecordRepository) TrashSummary(ctx context.Context, p access.Principal) (records.TrashSummary, error) {
	if p.KeyID != "" {
		return records.TrashSummary{}, records.ErrForbidden
	}
	out := records.TrashSummary{Items: []records.TrashCount{}}
	err := r.run(ctx, p, func(t *recordTx) error {
		if _, err := t.readWithWriteScope(""); err != nil {
			return err
		}
		// Reuse the count only for unrestricted administrators. Batch the
		// remaining counts with the same row restrictions as readTrash,
		// including list privacy for every caller.
		rows, err := t.Query(ctx, `SELECT i.object_key, count(*) FROM `+lifecycle+` l
 JOIN `+accountIdentities+` i USING (id)
 WHERE l.deleted_at IS NOT NULL AND i.object_key <> 'User'
 GROUP BY i.object_key ORDER BY i.object_key COLLATE "C"`)
		if err != nil {
			return err
		}
		counts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[records.TrashCount])
		if err != nil {
			return err
		}
		batch := new(pgx.Batch)
		for i := range counts {
			item := &counts[i]
			if !t.cat.HasRecordObject(item.Object) || !t.cat.ObjectUse(item.Object).Visible {
				item.Total = 0
				continue
			}
			d, err := t.decision(item.Object)
			if err != nil {
				return err
			}
			if !d.AllowsObject(item.Object, "read") {
				item.Total = 0
				continue
			}
			if !d.Admin || taskPrivateObject(item.Object) {
				plan := t.trashSelection(item.Object)
				batch.Queue("SELECT count(*)"+plan.tables+plan.from, plan.args...).QueryRow(func(row pgx.Row) error {
					return row.Scan(&item.Total)
				})
			}
		}
		if batch.Len() > 0 {
			if err := t.SendBatch(ctx, batch).Close(); err != nil {
				return err
			}
		}
		for _, item := range counts {
			if item.Total > 0 {
				out.Items = append(out.Items, item)
			}
		}
		return nil
	})
	if err != nil {
		return records.TrashSummary{}, err
	}
	return out, nil
}

func (r *RecordRepository) ListTrash(ctx context.Context, p access.Principal, object string, options records.ListOptions) ([]records.TrashedRow, error) {
	if options.Limit < 1 || options.Limit > records.MaxRequestRecords || options.Offset < 0 {
		return nil, records.ErrInvalid
	}
	return r.readTrash(ctx, p, object, "", options)
}

func (r *RecordRepository) GetTrash(ctx context.Context, p access.Principal, object, id string) (records.TrashedRow, error) {
	if !records.ValidID(id) {
		return records.TrashedRow{}, records.ErrInvalid
	}
	rows, err := r.readTrash(ctx, p, object, id, records.ListOptions{Limit: 1})
	if err != nil {
		return records.TrashedRow{}, err
	}
	if len(rows) == 0 {
		return records.TrashedRow{}, records.ErrNotFound
	}
	return rows[0], nil
}

func (r *RecordRepository) readTrash(ctx context.Context, p access.Principal, object, id string, options records.ListOptions) ([]records.TrashedRow, error) {
	var out []records.TrashedRow
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		out, err = t.trashRows(object, id, options)
		if err != nil || t.actor.KeyID == "" {
			return err
		}
		rows := make([]records.Row, len(out))
		for i := range out {
			rows[i] = out[i].Row
		}
		return t.exposeTagNames(object, rows...)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (t *recordTx) trashRows(object, id string, options records.ListOptions) ([]records.TrashedRow, error) {
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	if object == "User" {
		return nil, records.ErrForbidden
	}
	plan := t.trashSelection(object)
	plan.includeAvatar = options.IncludeAvatar
	plan.includeCover = options.IncludeCover
	if id != "" {
		plan.from += " AND o.id=" + addArg(&plan.args, id)
	}
	plan.from += " ORDER BY l.deleted_at DESC,o.id LIMIT " + addArg(&plan.args, options.Limit) + " OFFSET " + addArg(&plan.args, options.Offset)
	// A non-nil slice selects trash timestamps. Grow it only for rows read.
	plan.deletedAt = []time.Time{}
	rows, err := t.loadSelection(object, &plan, false)
	if err != nil {
		return nil, err
	}
	out := make([]records.TrashedRow, len(rows))
	for i, row := range rows {
		out[i] = records.TrashedRow{Row: row, DeletedAt: plan.deletedAt[i].UTC()}
	}
	return out, nil
}

func (r *RecordRepository) Archive(ctx context.Context, p access.Principal, object, id string, version int64) error {
	return r.runMutation(ctx, p, object, func(t *recordTx) error { return t.changeTrash(object, "archive", map[string]int64{id: version}) })
}

func (r *RecordRepository) Restore(ctx context.Context, p access.Principal, object, id string, version int64) (records.Row, error) {
	return r.RestoreWithValues(ctx, p, object, id, version, nil)
}

// A corrected restore must use the same graph for preview and confirmation.
// Membership edits need a separate graph plan, so only allow ordinary values
// on the selected root.
func (t *recordTx) planSingleLifecycle(object, id, action string, version int64, values map[string]any) (*lifecyclePlan, error) {
	plan, err := t.planLifecycle(object, action, map[string]int64{id: version})
	if err != nil || values == nil {
		return plan, err
	}
	if action != "restore" || len(values) == 0 {
		return nil, records.ErrInvalid
	}
	for key := range values {
		field, ok := t.cat.RecordInputField(object, key)
		if _, relation := t.cat.RelationBinding(object, field); !ok || relation {
			return nil, records.ErrInvalid
		}
	}
	plan.repair = &records.Node{Object: object, ID: id, Version: version, Values: values}
	return plan, nil
}

func (r *RecordRepository) RestoreWithValues(ctx context.Context, p access.Principal, object, id string, version int64, values map[string]any) (records.Row, error) {
	var row records.Row
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		plan, err := t.planSingleLifecycle(object, id, "restore", version, values)
		if err != nil {
			return err
		}
		if err := t.applyLifecycle(plan, "restore"); err != nil {
			return err
		}
		row, err = t.readRecord(records.Ref{Object: object, ID: id}, true)
		if err != nil {
			return err
		}
		return t.exposeTagNames(object, row)
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}

// EmptyTrash freezes membership and versions in the submission transaction.
// Records moved to trash later need a separate confirmation.
func (r *RecordRepository) EmptyTrash(ctx context.Context, p access.Principal, object string) (records.BatchResult, error) {
	var result records.BatchResult
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		command := records.BatchCommand{Mode: "chunked", Action: "purge", Confirm: true}
		if err := t.authorizeBatch(object, command); err != nil {
			return err
		}
		pinned := RecordRepository{transaction: t}
		selection, err := pinned.SelectRecords(ctx, p, object, records.SelectionRequest{Trash: true})
		if err != nil {
			return err
		}
		result = records.BatchResult{Mode: command.Mode, Action: command.Action, Total: selection.Count}
		if selection.Count == 0 {
			result.State = "succeeded"
			_, err := t.Exec(ctx, "DELETE FROM "+recordSelections+" WHERE id=$1", selection.Token)
			return err
		}
		command.Token = selection.Token
		return t.queueBatch(object, command, &result)
	})
	if err != nil {
		return records.BatchResult{}, err
	}
	return result, nil
}

func (r *RecordRepository) Purge(ctx context.Context, p access.Principal, object, id string, version int64) error {
	return r.runMutation(ctx, p, object, func(t *recordTx) error { return t.purgeTrash(object, map[string]int64{id: version}) })
}

// Lock and authorize the entire selection before comparing versions. An
// inaccessible row must not disclose even whether its version is current.
func (t *recordTx) lockLifecycle(object, action string, versions map[string]int64) ([]string, error) {
	if len(versions) == 0 {
		return nil, records.ErrInvalid
	}
	ids := sortedKeys(versions)
	for _, id := range ids {
		if !records.ValidID(id) || versions[id] < 1 || versions[id] > records.MaxSafeInteger {
			return nil, records.ErrInvalid
		}
		if action != "purge" && !t.reservationWriteAllowed(object, id) {
			return nil, records.ErrForbidden
		}
		if object == "Role" && id == metadata.GeneralRoleID {
			return nil, records.ErrForbidden
		}
	}
	permission := action
	if action == "purge" {
		permission = "delete"
	}
	if err := t.allow(object, permission); err != nil {
		return nil, err
	}
	d := t.decisions[object]
	if action == "purge" && !d.Admin {
		return nil, records.ErrForbidden
	}
	args := []any{ids, object}
	source := selection{}
	where := "l.deleted_at IS NULL"
	if action == "restore" || action == "purge" {
		if err := t.allow(object, "read"); err != nil {
			return nil, err
		}
		where = "l.deleted_at IS NOT NULL AND " + t.sourceFilter(object, d, "read", &args, &source)
	}
	where += " AND " + t.sourceFilter(object, d, permission, &args, &source)
	stmt := "SELECT o.id::text,l.version FROM " + objectTable(object) + " o JOIN " + lifecycle + " l USING(id) JOIN " + accountIdentities + " i USING(id)" + source.tables + " WHERE o.id=ANY($1::text[]::uuid[]) AND i.object_key=$2 AND " + where + " ORDER BY o.id FOR UPDATE OF l"
	rows, err := t.Query(t.ctx, stmt, args...)
	if err != nil {
		return nil, err
	}
	var id string
	var version int64
	stale := false
	tag, err := pgx.ForEachRow(rows, []any{&id, &version}, func() error {
		stale = stale || version != versions[id]
		return nil
	})
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() != int64(len(ids)) {
		return nil, records.ErrNotFound
	}
	if stale {
		return nil, records.ErrVersionConflict
	}
	return ids, nil
}

// Visibility transitions are set operations. A selected peer must not get a
// second version bump or temporarily orphan a required relation in this batch.
func (t *recordTx) applyLifecycle(p *lifecyclePlan, action string) error {
	restoring := action == "restore"
	if !restoring {
		if err := t.checkDeleteConditions(p); err != nil {
			return err
		}
		if err := t.releaseTaskBoards(p); err != nil {
			return err
		}
	}
	// A synchronized task and its source must cross the trash boundary
	// together. Ordinary contexts and old flags do not imply ownership.
	if ids := sortedKeys(p.versions["Task"]); len(ids) != 0 {
		var orphan bool
		err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+taskContexts+" c JOIN "+lifecycle+
			" l ON l.id=c.context_id WHERE c.crm_root AND c.task_id=ANY($1::text[]::uuid[]) AND (l.deleted_at IS NOT NULL)=$3 AND NOT c.context_id=ANY($2::text[]::uuid[]))",
			ids, sortedKeys(p.all), restoring).Scan(&orphan)
		if err != nil {
			return err
		}
		if orphan {
			return records.ErrConflict
		}
	}
	objects := sortedKeys(p.versions)
	affected := t.newGraph(records.Ref{Object: objects[0], ID: sortedKeys(p.versions[objects[0]])[0]})
	required := map[metadata.RelationBinding][]string{}
	for _, object := range objects {
		checks, err := t.lifecyclePeers(object, sortedKeys(p.versions[object]), p.all, affected, restoring)
		if err != nil {
			return err
		}
		for b, ids := range checks {
			required[b] = append(required[b], ids...)
		}
	}
	before, err := affected.captureRules()
	if err != nil {
		return err
	}
	if err := t.markLifecycle(p, restoring); err != nil {
		return err
	}
	for _, object := range objects {
		ids := sortedKeys(p.versions[object])
		for _, id := range ids {
			change := t.trackChange(records.Ref{Object: object, ID: id})
			change.Action = "delete"
			if restoring {
				change.Action = "restore"
			}
		}
		if err := t.pipelineLifecycle(object, ids, restoring); err != nil {
			return err
		}
		if err := t.auditRecords(object, ids, action); err != nil {
			var cause *pgconn.PgError
			if restoring && errors.As(err, &cause) && cause.Code == "23505" {
				// Never disclose the conflicting record, field value or hidden group.
				return records.ErrRestoreUnique
			}
			return err
		}
	}
	if p.repair != nil {
		// Once the lifecycle and active keys agree, the normal graph writer
		// can check update permission, field rules, history and version.
		node := *p.repair
		values, err := t.acceptTagNames(node.Object, node.Values)
		if err != nil {
			return err
		}
		node.Values = values
		graph, err := records.CommandGraph(t.cat, node, nil)
		if err != nil {
			return err
		}
		if _, err = t.persistGraph(graph); err != nil {
			return err
		}
		t.trackChange(graph.Root().Ref()).Action = "restore"
	}
	if restoring {
		// A list archived before boards had owners has no cascade to restore.
		if err := t.ensureTaskListBoards(sortedKeys(p.versions["TaskList"])); err != nil {
			return err
		}
	}
	for binding, anchors := range required {
		if err := t.requireMembers(binding, anchors); err != nil {
			return err
		}
	}
	byObject := map[string][]string{}
	for other := range affected.changed {
		byObject[other.Object] = append(byObject[other.Object], other.ID)
	}
	for _, key := range sortedKeys(byObject) {
		if err := t.bumpRecords(key, byObject[key]); err != nil {
			return err
		}
	}
	if restoring {
		for _, object := range objects {
			if err := t.checkRestoredValues(object, sortedKeys(p.versions[object]), p.parent); err != nil {
				return err
			}
			for id := range p.versions[object] {
				ref := records.Ref{Object: object, ID: id}
				affected.changed[ref] = true
				for _, rule := range t.dynamic[object] {
					if rule.Required == nil && rule.Invalid == nil && len(rule.Filters) == 0 {
						continue
					}
					if before == nil {
						before = ruleBaseline{}
					}
					before[endpoint{ref, rule.Field}] = ruleBefore{rule: rule, restoring: true}
				}
			}
		}
	}
	if err := t.refreshComputations(affected.changed); err != nil {
		return err
	}
	if err := t.ruleInputs(nil).validateRules(before, nil); err != nil {
		// Lifecycle rights never confer permission to discover incident rows.
		if errors.Is(err, records.ErrInvalid) {
			return records.ErrInvalid
		}
		return err
	}
	if p.versions["Role"] != nil || p.versions["Group"] != nil {
		t.membership = nil
		clear(t.decisions)
		clear(t.permissions)
	}
	return bumpRecordACLRevision(t.ctx, t.Tx)
}

// Required values on old rows can be missing after a metadata change.
// Check every stored role, including hidden ones, without applying unrelated
// current write constraints to the whole historical row.
func (t *recordTx) checkRestoredValues(object string, ids []string, parents map[string]string) error {
	type input struct{ field, kind, key string }
	var inputs []input
	d := t.decisions[object]
	args := []any{ids}
	cols := []string{"o.id::text", t.scopeExpr(object, d, d.RequiredScopes("read"), &args)}
	for field := range t.cat.RequiredCreateFields(object) {
		f, ft, _ := t.cat.RecordField(object, field)
		for key := range ft.RecordInputKeys(field) {
			inputs = append(inputs, input{field, f.Type, key})
			cols = append(cols, "to_jsonb(o."+attr(key)+")")
		}
	}
	if len(inputs) == 0 {
		return nil
	}
	rows, err := t.Query(t.ctx, "SELECT "+strings.Join(cols, ",")+" FROM "+objectTable(object)+" o WHERE o.id=ANY($1::text[]::uuid[]) ORDER BY o.id", args...)
	if err != nil {
		return err
	}
	var id string
	var scope metadata.RowScopes
	raw := make([]json.RawMessage, len(inputs))
	dest := []any{&id, &scope}
	for i := range raw {
		dest = append(dest, &raw[i])
	}
	_, err = pgx.ForEachRow(rows, dest, func() error {
		for i, attr := range inputs {
			var value any
			if len(raw[i]) > 0 {
				v, e := jsonutil.ParseValue(raw[i])
				if e != nil {
					return e
				}
				value = v
			}
			if !records.MissingRequiredInput(attr.kind, value) {
				continue
			}
			if parents[id] != "" || !records.ReadableField(t.cat, t.actor, object, attr.field) ||
				!t.cat.AttributeUse(object, attr.key).Visible || !d.PermitsValue("read", scope, attr.field, attr.key) {
				return records.ErrInvalid
			}
			return &records.FieldError{Object: object, ID: id, Field: attr.field, Code: "required"}
		}
		return nil
	})
	return err
}

// Look up active neighbours once per logical relation, including inverse
// endpoints. Requiredness is checked after every selected row changes state.
func (t *recordTx) lifecyclePeers(object string, ids []string, selected map[string]int64, affected *recordGraph, restoring bool) (map[metadata.RelationBinding][]string, error) {
	required := map[metadata.RelationBinding][]string{}
	for key, def := range t.defs.Objects {
		for field, rel := range def.Relations {
			mandatory := records.UnconditionallyRequired(def.Fields[field])
			if restoring && key == object && mandatory {
				b, _ := t.cat.RelationBinding(key, field)
				required[b] = ids
			}
			if !slices.Contains(rel.Targets, object) {
				continue
			}
			binding, _ := t.cat.RelationBinding(key, field)
			reverse := binding
			reverse.Reversed = !reverse.Reversed
			others, err := t.membersByAnchor(ids, reverse)
			if err != nil {
				return nil, err
			}
			check := map[string]bool{}
			peers := map[string]bool{}
			for _, members := range others {
				for _, other := range members {
					if _, removed := selected[other.ID]; removed {
						continue
					}
					affected.changed[other] = true
					peers[other.ID] = true
					affected.touchRuleInput(endpoint{other, field}, endpoint{})
					if !restoring && mandatory {
						check[other.ID] = true
					}
				}
			}
			if err := t.captureRelation(key, field, sortedKeys(peers)); err != nil {
				return nil, err
			}
			if len(check) > 0 {
				required[binding] = sortedKeys(check)
			}
		}
	}
	return required, nil
}

func (t *recordTx) requireMembers(binding metadata.RelationBinding, ids []string) error {
	members, err := t.membersByAnchor(ids, binding)
	if err != nil {
		return err
	}
	if len(members) != len(ids) {
		return records.ErrInvalid
	}
	return nil
}
