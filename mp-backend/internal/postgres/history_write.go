package postgres

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Column keys name catalog attributes (the field itself for collections).
// A relation stores only identities. Labels are independently protected and
// can change without a write to either endpoint of this relationship.
type historyValues struct {
	Columns map[string]json.RawMessage `json:"columns,omitempty"`
	Links   map[string][]records.Ref   `json:"links,omitempty"`
}

type pendingChange struct {
	dateRow           *records.Row // Loaded only when binding committed date triggers.
	columnWorkflows   []columnWorkflow
	closedByPipeline  bool
	bookingBacklog    bool
	releasedPerformer bool
	revokedAssignee   bool
	rebook            *records.Rebooking
	projecting        bool
	Object            string        `json:"object_key"`
	ID                string        `json:"record_id"`
	Action            string        `json:"action"`
	PurgeVersion      int64         `json:"purge_version,omitempty"`
	Before            historyValues `json:"values_before"`
	After             historyValues `json:"values_after"`
}

// Savepoints may extend the baseline of a record already changed by the
// outer transaction. The maps are mutable, their raw values and link lists
// are replaced as a whole.
func (t *recordTx) cloneHistory() map[string]*pendingChange {
	history := maps.Clone(t.history)
	for id, change := range history {
		c := *change
		c.columnWorkflows = slices.Clone(change.columnWorkflows)
		c.Before.Columns = maps.Clone(change.Before.Columns)
		c.Before.Links = maps.Clone(change.Before.Links)
		c.After.Columns = maps.Clone(change.After.Columns)
		c.After.Links = maps.Clone(change.After.Links)
		history[id] = &c
	}
	return history
}

func (t *recordTx) trackChange(ref records.Ref) *pendingChange {
	if t.history == nil {
		t.history = map[string]*pendingChange{}
	}
	if current := t.history[ref.ID]; current != nil {
		return current
	}
	newValues := func() historyValues {
		return historyValues{Columns: map[string]json.RawMessage{}, Links: map[string][]records.Ref{}}
	}
	change := &pendingChange{Object: ref.Object, ID: ref.ID, Action: "update", Before: newValues(), After: newValues()}
	t.history[ref.ID] = change
	return change
}

// Keep the first baseline across nested graph saves (including sequential
// import). The final read runs after key exchanges, hooks and calculations.
func (g *recordGraph) captureHistory(touched map[endpoint]bool) error {
	prior := map[string]*pendingChange{}
	for ref := range g.changed {
		change := g.t.trackChange(ref)
		if g.isNew(ref) {
			change.Action = "create"
		} else if g.merge != nil && ref == g.root && g.merge.restore {
			change.Action = "restore"
		}
		if node := g.nodes[ref.ID]; node != nil {
			// A status change also owns the read-only completion time. Capture
			// the original and final value just like an explicit scalar edit.
			if ref.Object == "Task" && node.data.Columns["status"] != nil {
				if _, _, ok := g.t.cat.RecordField("Task", "completedAt"); ok {
					node.trackCompletion = true
					change.After.Columns["completedAt"] = nil
					if _, known := change.Before.Columns["completedAt"]; !known && change.Action != "create" {
						prior[ref.ID] = change
					}
				}
			}
			for key := range node.data.Columns {
				change.After.Columns[key] = nil
				if _, known := change.Before.Columns[key]; !known && change.Action != "create" {
					prior[ref.ID] = change
				}
			}
		}
	}
	if err := g.t.historyColumns(prior, true); err != nil {
		return err
	}
	for ep := range touched {
		if !g.changed[ep.anchor] || ep.field == "" {
			continue
		}
		change := g.t.trackChange(ep.anchor)
		change.After.Links[ep.field] = nil
		if change.Action != "create" {
			// Only complete, unfiltered memberships enter the graph cache.
			// Never overwrite the first baseline during sequential import.
			if refs, loaded := g.baselines[ep]; loaded {
				if _, known := change.Before.Links[ep.field]; !known {
					change.Before.Links[ep.field] = refs
				}
				continue
			}
			prior[ep.anchor.ID] = change
		}
	}
	return g.t.historyLinks(prior, true)
}

func (t *recordTx) captureRelation(object, field string, ids []string) error {
	prior := map[string]*pendingChange{}
	for _, id := range ids {
		change := t.trackChange(records.Ref{Object: object, ID: id})
		change.After.Links[field] = nil
		prior[id] = change
	}
	return t.historyLinks(prior, true)
}

func (t *recordTx) historyLinks(changes map[string]*pendingChange, before bool) error {
	type relationKey struct{ object, field string }
	grouped := map[relationKey][]string{}
	for id, change := range changes {
		for field, final := range change.After.Links {
			if _, known := change.Before.Links[field]; before && known {
				continue
			}
			if !before && final != nil {
				change.finishLink(field, final)
				continue
			}
			key := relationKey{change.Object, field}
			grouped[key] = append(grouped[key], id)
		}
	}
	for key, ids := range grouped {
		binding, ok := t.cat.RelationBinding(key.object, key.field)
		if !ok {
			return records.ErrUnavailable
		}
		members, err := t.membersByAnchor(ids, binding)
		if err != nil {
			return err
		}
		for _, id := range ids {
			c := changes[id]
			if before {
				c.Before.Links[key.field] = members[id]
			} else {
				c.finishLink(key.field, members[id])
			}
		}
	}
	return nil
}

func (c *pendingChange) finishLink(field string, refs []records.Ref) {
	if slices.Equal(c.Before.Links[field], refs) {
		delete(c.Before.Links, field)
		delete(c.After.Links, field)
		return
	}
	c.After.Links[field] = refs
}

// Only the final response projection can supply the complete post-write
// membership. A later mutation clears that field in captureHistory or
// captureRelation. Unprojected endpoints use the batched read at commit.
func (t *recordTx) readLinkResult(ref records.Ref) (records.Row, error) {
	if c := t.history[ref.ID]; c != nil {
		c.projecting = true
		defer func() { c.projecting = false }()
	}
	return t.readRecord(ref, true)
}

// Query only columns actually written, once per object. This also keeps
// credential columns and unrelated wide values out of the journal.
func (t *recordTx) historyColumns(changes map[string]*pendingChange, before bool) error {
	columns := map[string]map[string]bool{}
	selected := map[string][]string{}
	for id, change := range changes {
		if len(change.After.Columns) == 0 {
			continue
		}
		object := change.Object
		selected[object] = append(selected[object], id)
		if columns[object] == nil {
			columns[object] = map[string]bool{}
		}
		for key := range change.After.Columns {
			columns[object][key] = true
		}
	}
	for object, ids := range selected {
		keys := sortedKeys(columns[object])
		var id string
		expr := []string{"o.id::text"}
		dest := []any{&id}
		raw := make([]json.RawMessage, len(keys))
		for i, key := range keys {
			expr = append(expr, "to_jsonb(o."+attr(key)+")")
			dest = append(dest, &raw[i])
		}
		rows, err := t.Query(t.ctx, "SELECT "+strings.Join(expr, ",")+" FROM "+objectTable(object)+" o WHERE o.id=ANY($1::text[]::uuid[])", ids)
		if err != nil {
			return err
		}
		tag, err := pgx.ForEachRow(rows, dest, func() error {
			change := changes[id]
			for i, key := range keys {
				if _, tracked := change.After.Columns[key]; !tracked {
					continue
				}
				value := raw[i]
				if before {
					if _, known := change.Before.Columns[key]; !known {
						change.Before.Columns[key] = slices.Clone(value)
					}
				} else if bytes.Equal(change.Before.Columns[key], value) {
					delete(change.Before.Columns, key)
					delete(change.After.Columns, key)
				} else {
					change.After.Columns[key] = slices.Clone(value)
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		if tag.RowsAffected() != int64(len(ids)) {
			return records.ErrUnavailable
		}
	}
	return nil
}

// A purged identity has no future read scope. Remove its values atomically
// with the row, including when a caller later supplies the same draft UUID.
func (t *recordTx) purgeHistory(object string, ids []string) error {
	rows, err := t.Query(t.ctx, "SELECT id::text,version FROM "+lifecycle+" WHERE id=ANY($1::text[]::uuid[])", ids)
	if err != nil {
		return err
	}
	var id string
	var version int64
	tag, err := pgx.ForEachRow(rows, []any{&id, &version}, func() error {
		change := t.trackChange(records.Ref{Object: object, ID: id})
		*change = pendingChange{Object: object, ID: id, Action: "purge", PurgeVersion: version}
		return nil
	})
	if err != nil {
		return err
	}
	if tag.RowsAffected() != int64(len(ids)) {
		return records.ErrUnavailable
	}
	_, err = t.Exec(t.ctx, "DELETE FROM "+recordChanges+" WHERE record_id=ANY($1::text[]::uuid[])", ids)
	return err
}

const changeCommitLock = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mpcrm_record_changes.commit',0))"

// Finish assignment effects before capturing the replay ACL revision.
// A released occupancy advances that revision like any visibility change.
func (t *recordTx) finalizeAssignments() error {
	if err := t.reconcileAssignmentMemberships(); err != nil {
		return err
	}
	return t.syncBookingAssignees()
}

func (t *recordTx) flushHistory() error {
	if len(t.history) == 0 {
		return nil
	}
	if t.replayKey == "" {
		if err := t.finalizeAssignments(); err != nil {
			return err
		}
	}
	if err := t.autoBookTasks(); err != nil {
		return err
	}
	if err := t.historyColumns(t.history, false); err != nil {
		return err
	}
	if err := t.updateSearchDocuments(); err != nil {
		return err
	}
	if err := t.scheduleTitleChanges(); err != nil {
		return err
	}
	if err := t.historyLinks(t.history, false); err != nil {
		return err
	}
	if err := t.validateTaskChanges(); err != nil {
		return err
	}
	if err := t.validateResourceTasks(false); err != nil {
		return err
	}
	if err := t.scheduleTasks(false); err != nil {
		return err
	}
	var ids []string
	objects, actions := map[string]bool{}, map[string]bool{}
	linksChanged := false
	batch := make([]*pendingChange, 0, len(t.history))
	for _, id := range sortedKeys(t.history) {
		row := t.history[id]
		batch = append(batch, row)
		objects[row.Object], actions[row.Action] = true, true
		linksChanged = linksChanged || len(row.After.Links) != 0
		if row.Action != "purge" {
			ids = append(ids, id)
		}
	}
	actor := t.actor.SubjectID
	if actor == "" {
		actor = iam.SystemUserID
	}
	// Match subscribers in a single trip before serializing writers. No
	// callbacks may write to this connection until all batch reads succeed.
	var reads pgx.Batch
	var favorites []favoriteSubscription
	var webhooks bool
	keys, kinds := sortedKeys(objects), sortedKeys(actions)
	readFavorites(&reads, ids, actor, &favorites)
	readWebhookInterest(&reads, keys, kinds, &webhooks)
	if linksChanged {
		kinds = append(kinds, "relate", "unrelate", "assigned")
	}
	defs := t.workflowTriggers(&reads, keys, kinds)
	outgoing := t.outgoingTriggers(&reads, keys, false)
	if err := t.SendBatch(t.ctx, &reads).Close(); err != nil {
		return err
	}
	if err := t.notifyFavorites(favorites); err != nil {
		return err
	}
	links, err := t.triggerWorkflows(batch, defs)
	if err != nil {
		return err
	}
	deliveries, err := t.matchOutgoing(batch, outgoing)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(batch)
	if err != nil {
		return err
	}
	statement := appendHistory
	if webhooks {
		statement += enqueueWebhookEvents
	}
	args := []any{raw, actor}
	tail := " SELECT 1 FROM wake"
	if len(links) > 0 {
		bindings, err := json.Marshal(links)
		if err != nil {
			return err
		}
		args = append(args, bindings, t.workflowCause)
		statement += linkWorkflowEvents
		tail = " SELECT count(*) FROM linked, wake"
	}
	if len(deliveries) > 0 {
		tickets, err := json.Marshal(deliveries)
		if err != nil {
			return err
		}
		args = append(args, tickets)
		statement += fmt.Sprintf(enqueueOutgoing, len(args))
	}
	statement += tail
	// Sequence allocation alone can invert commit order. Serialize only the
	// terminal append, until COMMIT. Aborted allocations may leave holes.
	if _, err := t.Exec(t.ctx, changeCommitLock); err != nil {
		return err
	}
	if len(links) == 0 {
		_, err = t.Exec(t.ctx, statement, args...)
		return err
	}
	var linked int
	if err := t.QueryRow(t.ctx, statement, args...).Scan(&linked); err != nil {
		return err
	}
	if linked != len(links) {
		return records.ErrUnavailable
	}
	return nil
}

// A join against jsonb_to_recordset can scan all lifecycle rows even for
// one edit. Under SERIALIZABLE that makes unrelated writers conflict.
// Look up each live version by primary key within the same batch.
const appendHistory = `WITH inserted AS (
 INSERT INTO ` + recordChanges + `(object_key,record_id,version,action,actor_id,values_before,values_after)
 SELECT c.object_key,c.record_id,
        coalesce(c.purge_version,(SELECT l.version FROM ` + lifecycle + ` l WHERE l.id=c.record_id)),
        c.action,$2,c.values_before,c.values_after
 FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS c(object_key text,record_id uuid,purge_version bigint,action text,values_before jsonb,values_after jsonb)
 RETURNING event_id,record_id,object_key,action
), wake AS (SELECT pg_catalog.pg_notify('mpcrm_record_changes',''))`
