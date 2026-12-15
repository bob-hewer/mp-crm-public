package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const (
	draftReservations = recordNamespace + ".draft_reservations"
	returnedNumbers   = recordNamespace + ".returned_numbers"
)

func (r *RecordRepository) WithDraftExpiry(expiry func(context.Context, string, records.Ref) (time.Time, error)) *RecordRepository {
	next := *r
	next.draftExpiry = expiry
	return &next
}

const releaseReservation = `WITH released AS (
 DELETE FROM ` + draftReservations + ` WHERE owner_scope=$1 AND root_object=$2 AND draft_id=$3
 RETURNING object_key,field_key,number)
 INSERT INTO ` + returnedNumbers + `(object_key,field_key,number)
 SELECT object_key,field_key,number FROM released WHERE number IS NOT NULL`

// A confirmed Redis cancellation cannot be undone. If SQL is unavailable,
// cleanup can safely recover the unchanged reservation after its deadline.
func (r *RecordRepository) ReleaseDraft(ctx context.Context, p iam.Principal, ref records.Ref) error {
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockDraftNumbers(ctx, tx, ref.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE `+recordUploads+` SET draft_id=NULL, expires_at=statement_timestamp() WHERE owner_id=$1 AND draft_id=$2 AND bound_to IS NULL`, p.SubjectID, ref.ID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, releaseReservation, drafts.ForPrincipal(p).Scope(), ref.Object, ref.ID)
		return err
	})
}

// SQL expiry selects candidates only. Redis can extend a live draft without
// touching its SQL reservation. No transaction or connection is held across
// Redis calls. A closed draft UUID cannot be reopened.
func (r *RecordRepository) PruneExpiredReservations(ctx context.Context, limit int) (int64, error) {
	if limit < 1 || limit > 1000 {
		return 0, records.ErrInvalid
	}
	if r.draftExpiry == nil {
		return 0, records.ErrUnavailable
	}
	rows, err := r.pool.Query(ctx, `SELECT owner_scope,root_object,draft_id::text,node_id::text,field_key,expires_at
 FROM `+draftReservations+`
 WHERE expires_at<=statement_timestamp() ORDER BY expires_at,draft_id,node_id,field_key LIMIT $1`, limit)
	if err != nil {
		return 0, err
	}
	type candidate struct {
		Scope, Object, Draft, Node, Field string
		Deadline                          time.Time
	}
	page, err := pgx.CollectRows(rows, pgx.RowToStructByPos[candidate])
	if err != nil || len(page) == 0 {
		return 0, err
	}
	var owners, objects, roots, nodes, fields []string
	var before, after []time.Time
	var live []bool
	deadlines := map[string]time.Time{}
	for _, c := range page {
		deadline, ok := deadlines[c.Draft]
		if !ok {
			deadline, err = r.draftExpiry(ctx, c.Scope, records.Ref{Object: c.Object, ID: c.Draft})
			if err != nil {
				return 0, err
			}
			deadlines[c.Draft] = deadline
		}
		owners = append(owners, c.Scope)
		objects = append(objects, c.Object)
		roots = append(roots, c.Draft)
		nodes = append(nodes, c.Node)
		fields = append(fields, c.Field)
		before = append(before, c.Deadline)
		after = append(after, deadline)
		live = append(live, !deadline.IsZero())
	}
	// A concurrent save deletes the very same rows inside its record/receipt
	// transaction. Recheck the deadline and use only DELETE RETURNING, so
	// neither a losing cleanup nor an already consumed row can free a number.
	var count int64
	err = r.pool.QueryRow(ctx, `WITH candidates AS (
 SELECT * FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::timestamptz[],$7::timestamptz[],$8::bool[])
 AS x(owner,object,root,node,field,old_deadline,new_deadline,live)
 ), current_page AS (
 SELECT r.draft_id,r.node_id,r.field_key,c.new_deadline,c.live FROM `+draftReservations+` r
 JOIN candidates c ON r.owner_scope=c.owner AND r.root_object=c.object AND r.draft_id=c.root::uuid
 AND r.node_id=c.node::uuid AND r.field_key=c.field AND r.expires_at=c.old_deadline
 WHERE r.expires_at<=statement_timestamp() FOR UPDATE OF r SKIP LOCKED
 ), extended AS (
 UPDATE `+draftReservations+` r SET expires_at=c.new_deadline FROM current_page c
 WHERE c.live AND (r.draft_id,r.node_id,r.field_key)=(c.draft_id,c.node_id,c.field_key)
 RETURNING 1
 ), expired AS (
 DELETE FROM `+draftReservations+` r USING current_page c
 WHERE NOT c.live AND (r.draft_id,r.node_id,r.field_key)=(c.draft_id,c.node_id,c.field_key)
 RETURNING r.object_key,r.field_key,r.number
 ), released AS (
 INSERT INTO `+returnedNumbers+`(object_key,field_key,number)
 SELECT object_key,field_key,number FROM expired WHERE number IS NOT NULL
 ) SELECT (SELECT count(*) FROM extended)+(SELECT count(*) FROM expired)`,
		owners, objects, roots, nodes, fields, before, after, live).Scan(&count)
	return count, err
}
