package postgres

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

var insertRecordIdentities = `WITH ids AS (
 INSERT INTO ` + accountIdentities + `(id,object_key)
 SELECT id::uuid,object_key FROM unnest($1::text[],$2::text[]) AS n(id,object_key) RETURNING id
) INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids`

// Create all identities, then the concrete rows. Business FKs are assigned
// only after every concrete target exists. This also supports cycles across
// tables. Per-row diagnostics can name the submitted draft without inspecting
// PostgreSQL's localized detail or revealing the row that owns a unique value.
func (g *recordGraph) writeRecords() error {
	var ids, types []string
	var existing, fresh []*plannedRecord
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		if node.create {
			ids = append(ids, id)
			types = append(types, node.ref.Object)
			fresh = append(fresh, node)
		} else if len(node.data.Columns) > 0 {
			existing = append(existing, node)
		}
	}
	if len(ids) > 0 {
		if _, err := g.t.Exec(g.t.ctx, insertRecordIdentities, ids, types); err != nil {
			return err
		}
	}
	rows := append(existing, fresh...)
	if len(rows) == 0 {
		return nil
	}
	batch := new(pgx.Batch)
	g.releaseBoardPositions(batch, existing)
	// PostgreSQL checks uniqueness before the next row is written. When
	// multiple existing rows submit the same unique field, release the
	// explicitly addressed keys first so even cyclic exchanges are possible.
	type fieldColumn struct{ object, field, column string }
	releases := map[fieldColumn][]string{}
	for _, r := range existing {
		for _, field := range g.t.writtenFields(r.ref.Object, r.data) {
			if _, ok := g.t.uniqueFields[r.ref.Object][field]; !ok && !g.t.compositeMember(r.ref.Object, field, "") {
				continue
			}
			for _, a := range g.t.cat.Attributes(r.ref.Object) {
				if a.Field != field {
					continue
				}
				column := a.Key
				if _, ok := r.data.Columns[field]; ok {
					column = field
				}
				if _, ok := r.data.Columns[column]; !ok {
					continue
				}
				key := fieldColumn{r.ref.Object, field, column}
				releases[key] = append(releases[key], r.ref.ID)
				break // A single NULL releases a composite UNIQUE constraint.
			}
		}
	}
	for key, refs := range releases {
		// Rows can exchange tuples by editing different members.
		if len(refs) > 1 || len(existing) > 1 && g.t.compositeMember(key.object, key.field, "") {
			batch.Queue("UPDATE "+objectTable(key.object)+" SET "+attr(key.column)+"=NULL WHERE id IN (SELECT unnest($1::text[])::uuid)", refs)
		}
	}
	releaseCount := batch.Len()
	for _, r := range rows {
		if err := g.queueScalars(batch, r); err != nil {
			return err
		}
	}
	results := g.t.SendBatch(g.t.ctx, batch)
	defer results.Close()
	for range releaseCount {
		if _, err := results.Exec(); err != nil {
			return err
		}
	}
	for _, r := range rows {
		if _, err := results.Exec(); err != nil {
			return g.scalarError(r, err)
		}
	}
	if err := results.Close(); err != nil {
		return err
	}
	for _, r := range fresh {
		if r.ref.Object == "Role" {
			if !g.t.rolePublisher {
				return records.ErrUnavailable
			}
			if _, err := g.t.Exec(g.t.ctx, "INSERT INTO "+pendingRoleACL+" (role_id,actor,replay_key) VALUES($1,$2,NULLIF($3,''))", r.ref.ID, g.t.actor.SubjectID, g.t.replayKey); err != nil {
				return err
			}
			g.t.pendingRoles = true
		}
	}
	return nil
}

func (g *recordGraph) queueScalars(batch *pgx.Batch, node *plannedRecord) error {
	table := objectTable(node.ref.Object)
	physical := map[string]any{}
	var cols, values, assign []string
	for _, k := range sortedKeys(node.data.Columns) {
		col := attr(k)
		cols = append(cols, col)
		values = append(values, "v."+col)
		assign = append(assign, col+"=v."+col)
		physical[schema.AttributeColumn(k)] = node.data.Columns[k]
	}
	if node.trackCompletion {
		// Native writes share the transaction clock. Re-sending the status
		// must not restamp the task. Restore supplies its own source instant.
		status, completed := attr("status"), attr("completedAt")
		expression := "CASE WHEN v." + status + "='completed' THEN transaction_timestamp() END"
		if node.create {
			cols = append(cols, completed)
			values = append(values, expression)
		} else {
			assign = append(assign, completed+"=CASE WHEN o."+status+"=v."+status+" THEN o."+completed+" ELSE "+expression+" END")
		}
	}
	raw, err := json.Marshal(physical)
	if err != nil {
		return err
	}
	from := " FROM pg_catalog.jsonb_populate_record(NULL::" + table + ",$1::jsonb) v"
	args := []any{string(raw), node.ref.ID}
	var stmt string
	if node.create {
		// Partial unique indexes exclude deleted rows. The marker must be part
		// of the insert itself when restoring an older row with a reused key.
		if node.trashed && schema.HasTrashMarker(node.ref.Object) {
			cols = append(cols, schema.TrashColumn)
			values = append(values, "TRUE")
		}
		cols = append(cols, "id", attr("createdAt"), attr("createdById"), attr("updatedAt"), attr("updatedById"))
		values = append(values, "$2", "transaction_timestamp()", "$3", "transaction_timestamp()", "$3")
		stmt = "INSERT INTO " + table + "(" + strings.Join(cols, ",") + ") SELECT " + strings.Join(values, ",") + from
		args = append(args, g.t.actor.SubjectID)
	} else {
		stmt = "UPDATE " + table + " o SET " + strings.Join(assign, ",") + from + " WHERE o.id=$2"
	}
	batch.Queue(stmt, args...)
	return nil
}

func (g *recordGraph) scalarError(node *plannedRecord, err error) error {
	var cause *pgconn.PgError
	if !errors.As(err, &cause) || cause.TableName != schema.ObjectTable(node.ref.Object) {
		return err
	}
	for _, field := range g.t.writtenFields(node.ref.Object, node.data) {
		if cause.Code == "23505" && g.t.compositeMember(node.ref.Object, field, cause.ConstraintName) {
			return fieldIssue(endpoint{node.ref, field}, "unique")
		}
		if name, ok := g.t.uniqueFields[node.ref.Object][field]; ok && cause.Code == "23505" && name.Constraint == cause.ConstraintName {
			return fieldIssue(endpoint{node.ref, field}, "unique")
		}
	}
	return err
}
func fieldIssue(ep endpoint, code string) error {
	return &records.FieldError{Object: ep.anchor.Object, ID: ep.anchor.ID, Field: ep.field, Code: code}
}

func (t *recordTx) clearFKs(b metadata.RelationBinding, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := t.Exec(t.ctx, "UPDATE "+objectTable(b.OwnerObject)+" SET "+attr(b.OwnerField+"Id")+"=NULL WHERE id=ANY($1::text[]::uuid[])", ids)
	return err
}

func (g *recordGraph) writeFKs(b metadata.RelationBinding, owners []endpoint, submitted map[endpoint]endpoint) error {
	if len(owners) == 1 {
		ep := owners[0]
		return g.writeFK(ep, g.single[ep], submitted[ep])
	}
	ids := make([]string, len(owners))
	targets := make([]string, len(owners))
	clearAll := true
	for i, ep := range owners {
		ids[i] = ep.anchor.ID
		targets[i] = g.single[ep].ID
		clearAll = clearAll && targets[i] == ""
	}
	if clearAll {
		return g.t.clearFKs(b, ids)
	}
	// Keep the successful batch set-based. PostgreSQL does not return the
	// submitted endpoint on a constraint failure, so replay only that column
	// under the same snapshot to recover the ordinary field diagnostics.
	t := g.t
	sp, err := t.Begin(t.ctx)
	if err != nil {
		return err
	}
	_, err = sp.Exec(t.ctx, "UPDATE "+objectTable(b.OwnerObject)+" AS dst SET "+attr(b.OwnerField+"Id")+"=NULLIF(src.target,'')::uuid FROM unnest($1::text[], $2::text[]) AS src(owner,target) WHERE dst.id=src.owner::uuid", ids, targets)
	if err == nil {
		return sp.Commit(t.ctx)
	}
	var cause *pgconn.PgError
	if !errors.As(err, &cause) || (cause.Code != "23505" && cause.Code != "23503") {
		return err
	}
	if rollbackErr := sp.Rollback(t.ctx); rollbackErr != nil {
		return rollbackErr
	}
	for _, ep := range owners {
		if err := g.writeFK(ep, g.single[ep], submitted[ep]); err != nil {
			return err
		}
	}
	return nil
}

func (g *recordGraph) writeFK(ep endpoint, target records.Ref, submitted endpoint) error {
	var value any
	if target.ID != "" {
		value = target.ID
	}
	_, err := g.t.Exec(g.t.ctx, "UPDATE "+objectTable(ep.anchor.Object)+" SET "+attr(ep.field+"Id")+"=$2 WHERE id=$1", ep.anchor.ID, value)
	var cause *pgconn.PgError
	if errors.As(err, &cause) && cause.TableName == schema.ObjectTable(ep.anchor.Object) {
		if cause.Code == "23505" && g.t.compositeMember(ep.anchor.Object, ep.field, cause.ConstraintName) {
			return fieldIssue(submitted, "unique")
		}
		if name, ok := g.t.uniqueFields[ep.anchor.Object][ep.field]; ok && cause.Code == "23505" && name.Constraint == cause.ConstraintName {
			return fieldIssue(submitted, "relation_occupied")
		}
		// The only modified column is the published reference for this field.
		if cause.Code == "23503" {
			return fieldIssue(submitted, "invalid_reference")
		}
	}
	return err
}
