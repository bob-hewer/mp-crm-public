package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

const (
	boardVersions  = recordNamespace + ".board_versions"
	boardPositions = recordNamespace + ".board_positions"
)

// Like saved views, an installation can upgrade once. Lost or replaced
// position tables must not make an existing board look empty.
func reconcileBoardOrder(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='board_order_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+boardVersions+`(
 object_key text NOT NULL,field_key text NOT NULL,version bigint NOT NULL CHECK(version>0),
 PRIMARY KEY(object_key,field_key));
 CREATE TABLE `+boardPositions+`(
 object_key text NOT NULL,field_key text NOT NULL,column_key text NOT NULL,
 record_id uuid NOT NULL REFERENCES `+accountIdentities+`(id) ON DELETE CASCADE,
 rank_value bigint NOT NULL CHECK(rank_value>0),
 PRIMARY KEY(object_key,field_key,record_id));
 CREATE INDEX ON `+boardPositions+`(record_id);
 ALTER TABLE `+accountRegistration+` ADD COLUMN board_order_store oid[];
 UPDATE `+accountRegistration+` SET board_order_store=ARRAY['`+boardVersions+`'::regclass::oid,'`+boardPositions+`'::regclass::oid] WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN board_order_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	err := tx.QueryRow(ctx, `SELECT board_order_store=ARRAY[pg_catalog.to_regclass($1)::oid,pg_catalog.to_regclass($2)::oid]
 FROM `+accountRegistration+` WHERE singleton`, boardVersions, boardPositions).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return errors.New("board order storage was lost or replaced")
	}
	return nil
}

func (t *recordTx) boardVersion(object, field string) (int64, error) {
	if !presentation.BoardField(t.cat, object, field) {
		return 0, records.ErrInvalid
	}
	var version int64
	err := t.QueryRow(t.ctx, "SELECT COALESCE((SELECT version FROM "+boardVersions+" WHERE object_key=$1 AND field_key=$2),1)", object, field).Scan(&version)
	return version, err
}

func boardColumn(value any) string {
	if value == nil {
		return "u"
	}
	return "v:" + fmt.Sprint(value)
}

// A manual rank belongs to one uninterrupted stay in a column. Check both
// sides before scalar writes so a card returning to a column cannot reclaim
// a stale rank left by an older installation. A manual move places it again
// in the same transaction. Other grouping fields keep their own positions.
func (g *recordGraph) releaseBoardPositions(batch *pgx.Batch, rows []*plannedRecord) {
	type changes struct{ ids, columns []string }
	boards := map[string]map[string]*changes{}
	for _, row := range rows {
		object := row.ref.Object
		for field, value := range row.data.Columns {
			if !presentation.BoardField(g.t.cat, object, field) {
				continue
			}
			if boards[object] == nil {
				boards[object] = map[string]*changes{}
			}
			if boards[object][field] == nil {
				boards[object][field] = &changes{}
			}
			group := boards[object][field]
			group.ids = append(group.ids, row.ref.ID)
			group.columns = append(group.columns, boardColumn(value))
		}
	}
	for _, object := range sortedKeys(boards) {
		for _, field := range sortedKeys(boards[object]) {
			group := boards[object][field]
			stmt := "DELETE FROM " + boardPositions + " bp USING " + objectTable(object) + ` o,
 unnest($3::text[], $4::text[]) AS next(id, column_key)
 WHERE bp.object_key=$1 AND bp.field_key=$2 AND bp.record_id=next.id::uuid AND o.id=bp.record_id
 AND (bp.column_key<>next.column_key OR bp.column_key<>coalesce('v:'||o.` + attr(field) + `::text,'u'))`
			batch.Queue(stmt, object, field, group.ids, group.columns)
		}
	}
}

const laneOrder = "row_number() OVER (ORDER BY bp.rank_value NULLS LAST, o.id)"

func orderBoard(plan *selection, field string, value any, version int64) {
	key := addArg(&plan.args, field)
	column := addArg(&plan.args, boardColumn(value))
	plan.tables += " LEFT JOIN " + boardPositions +
		" bp ON bp.object_key=$1 AND bp.field_key=" + key + " AND bp.column_key=" + column + " AND bp.record_id=o.id"
	plan.manualBoard = true
	// Preserve both the source card and the shared manual order in the cursor.
	order, _ := json.Marshal([]any{"manual", field, version})
	plan.cursorScope = append(order, plan.cursorScope...)
}

// Keep internal ranks off the wire. Seek from the same authorized card
// even if an earlier card left the selection without a manual reorder.
func (t *recordTx) boardAnchor(plan selection, id string) ([]*string, error) {
	var rank *string
	stmt := "SELECT bp.rank_value::text" + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, id) + "::uuid"
	err := t.QueryRow(t.ctx, stmt, plan.args...).Scan(&rank)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, records.ErrVersionConflict
	}
	return []*string{rank}, err
}

func (r *RecordRepository) MoveBoard(ctx context.Context, p access.Principal, m presentation.BoardMove) (records.Row, error) {
	if m.Position == nil || !records.ValidID(m.ID) || m.Version < 1 || m.Version > records.MaxSafeInteger {
		return records.Row{}, records.ErrInvalid
	}
	var result records.Row
	err := r.runMutation(ctx, p, m.Object, func(t *recordTx) error {
		change, err := m.Change(t.cat)
		if err != nil {
			return err
		}
		ref := records.Ref{Object: m.Object, ID: m.ID}
		if err = t.checkAccess(ref, "update", []string{m.GroupBy}); err != nil {
			return err
		}
		if !records.WritableField(t.cat, t.actor, m.Object, m.GroupBy, false) {
			return records.ErrForbidden
		}
		row, err := t.read(ref)
		if err != nil {
			return err
		}
		current, visible := row.Values[m.GroupBy]
		if !visible {
			return records.ErrForbidden
		}
		if row.Version != m.Version {
			return records.ErrVersionConflict
		}
		pos := m.Position
		if err = t.advanceBoard(m.Object, m.GroupBy, pos.BoardVersion); err != nil {
			return err
		}
		// Nested commands use the same serializable transaction and replay
		// receipt. An invalid anchor rolls back the stage and its effects too.
		writer := RecordRepository{transaction: t}
		switch {
		case current == m.Value:
			if pos.ModelRevision != "" {
				return records.ErrInvalid
			}
			// A pure reorder changes only the board revision and no business
			// values. Do not start a workflow or make a second stage visit.
			result = row
		case pos.ModelRevision != "":
			state, _, err := t.currentStage(ref)
			if err != nil {
				return err
			}
			to, ok := m.Value.(string)
			if !ok || state.Field != m.GroupBy {
				return records.ErrInvalid
			}
			result, err = writer.Transition(ctx, p, ref, pipelines.Command{To: to, ModelRevision: pos.ModelRevision, Version: m.Version, Values: pos.Values}, false)
			if err != nil {
				return err
			}
		default:
			result, err = writer.Update(ctx, p, m.Object, m.ID, change)
			if err != nil {
				return err
			}
		}
		if v, ok := result.Values[m.GroupBy]; !ok || v != m.Value {
			return records.ErrVersionConflict
		}
		return t.placeCard(m)
	})
	if err != nil {
		return records.Row{}, err
	}
	return result, nil
}

func (t *recordTx) advanceBoard(object, field string, expected int64) error {
	if _, err := t.Exec(t.ctx, "INSERT INTO "+boardVersions+" VALUES($1,$2,1) ON CONFLICT DO NOTHING", object, field); err != nil {
		return err
	}
	tag, err := t.Exec(t.ctx, "UPDATE "+boardVersions+" SET version=version+1 WHERE object_key=$1 AND field_key=$2 AND version=$3", object, field, expected)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return records.ErrVersionConflict
	}
	return nil
}

func (t *recordTx) placeCard(m presentation.BoardMove) error {
	pos := m.Position
	anchor, delta := pos.Before, int64(-1)
	if pos.After != "" {
		anchor, delta = pos.After, 1
	}
	if anchor != "" {
		row, err := t.read(records.Ref{Object: m.Object, ID: anchor})
		if err != nil {
			return err
		}
		if v, ok := row.Values[m.GroupBy]; !ok || v != m.Value {
			return records.ErrVersionConflict
		}
	}
	// The internal sequence includes hidden and unloaded neighbors. Preserve
	// their relative order without reading their values into the response or
	// touching their records. Only changed position rows are written.
	stmt := `WITH lane AS (
 SELECT o.id,2*` + laneOrder + ` AS seq FROM ` + objectTable(m.Object) + ` o
 LEFT JOIN ` + lifecycle + ` l ON l.id=o.id
 LEFT JOIN ` + boardPositions + ` bp ON bp.object_key=$1 AND bp.field_key=$2 AND bp.record_id=o.id AND bp.column_key=$3
 WHERE o.id<>$4 AND ` + activeClause(m.Object) + ` AND o.` + attr(m.GroupBy) + ` IS NOT DISTINCT FROM $5
 ), placed AS (
 SELECT id,seq FROM lane UNION ALL
 SELECT $4::uuid,coalesce((SELECT seq+$7::bigint FROM lane WHERE id=$6::uuid),9223372036854775807)
 )
 INSERT INTO ` + boardPositions + ` AS previous(object_key,field_key,column_key,record_id,rank_value)
 SELECT $1,$2,$3,id,row_number() OVER (ORDER BY seq) FROM placed
 ON CONFLICT(object_key,field_key,record_id) DO UPDATE SET column_key=excluded.column_key,rank_value=excluded.rank_value
 WHERE (previous.column_key,previous.rank_value) IS DISTINCT FROM (excluded.column_key,excluded.rank_value)`
	var neighbor any
	if anchor != "" {
		neighbor = anchor
	}
	_, err := t.Exec(t.ctx, stmt, m.Object, m.GroupBy, boardColumn(m.Value), m.ID, m.Value, neighbor, delta)
	return err
}
