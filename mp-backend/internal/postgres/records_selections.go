package postgres

import (
	"context"
	"errors"
	"strconv"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

const recordSelections = recordNamespace + ".selections"

// The ID and version arrays are built from the same ordered record set.
// Nothing from a record's display projection is stored in this receipt.
func reconcileSelections(ctx context.Context, tx pgx.Tx) error {
	// Keep the identity of the store. A queued job may still depend on expired selections.
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_selection_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+recordSelections+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 actor uuid NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
 key_id text NOT NULL, object_key text NOT NULL, trash boolean NOT NULL,
 digest text NOT NULL, acl_revision bigint NOT NULL, expires_at timestamptz NOT NULL,
 ids uuid[] NOT NULL, versions bigint[] NOT NULL, job_id uuid UNIQUE,
 CHECK(cardinality(ids)=cardinality(versions)));
 CREATE INDEX selections_expiry ON `+recordSelections+`(expires_at) WHERE job_id IS NULL;
    ALTER TABLE `+accountRegistration+` ADD COLUMN record_selection_store oid;
    UPDATE `+accountRegistration+` SET record_selection_store='`+recordSelections+`'::regclass::oid WHERE singleton;
    ALTER TABLE `+accountRegistration+` ALTER COLUMN record_selection_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_selection_store=pg_catalog.to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, recordSelections).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record selection store is missing or was replaced")
	}
	return nil
}

func (r *RecordRepository) SelectRecords(ctx context.Context, p access.Principal, object string, request records.SelectionRequest) (records.Selection, error) {
	return r.selectRecordSet(ctx, p, object, request, nil)
}

// Explicit worksheet IDs retain the caller's order. Filters and selection
// tokens use the same deterministic ID order as a batch operation.
func (r *RecordRepository) selectRecordSet(ctx context.Context, p access.Principal, object string, request records.SelectionRequest, ids []string) (records.Selection, error) {
	var out records.Selection
	q := request.Query
	if !validRecordIDs(request.Exclude) || q.CandidateField != "" || q.Source != nil || q.Fields != nil || q.Sort != nil || q.Limit != 0 || q.Cursor != "" || q.CountOnly || q.IncludeTotal || q.Search != "" && !validSearch(q.Search) {
		return out, records.ErrInvalid
	}
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		if object == "User" {
			return records.ErrForbidden
		}
		plan := t.baseSelection(object)
		if request.Trash {
			plan = t.trashSelection(object)
		}
		pred, err := t.queryFilter(object, q.Filter, q.FilterText, &plan)
		if err != nil {
			return err
		}
		plan.from += " AND (" + pred + ")"
		if q.Search != "" {
			if _, err = t.matchTitle(object, q.Search, &plan); err != nil {
				return err
			}
		}
		if len(request.Exclude) > 0 {
			plan.from += " AND NOT (o.id=ANY(" + addArg(&plan.args, request.Exclude) + "::text[]::uuid[]))"
		}
		rev, err := recordACLRevision(ctx, t.Tx)
		if err != nil {
			return err
		}
		// Reap idle tokens in bounded batches. Submitted jobs own their input
		// until the worker commits its last page or the job fails.
		if _, err = t.Exec(ctx, "DELETE FROM "+recordSelections+" WHERE id IN (SELECT id FROM "+recordSelections+" WHERE expires_at<=now() AND job_id IS NULL ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)"); err != nil {
			return err
		}
		order := "o.id"
		if ids != nil {
			arg := addArg(&plan.args, ids) + "::text[]::uuid[]"
			plan.from += " AND o.id=ANY(" + arg + ")"
			order = "array_position(" + arg + ",o.id)"
		}
		stmt := "WITH matches AS (SELECT o.id,l.version," + order + " AS ordinal" + plan.tables + plan.from + " ORDER BY ordinal LIMIT " + strconv.Itoa(records.SelectionLimit+1) + ") INSERT INTO " + recordSelections +
			"(actor,key_id,object_key,trash,digest,acl_revision,expires_at,ids,versions) SELECT " +
			addArg(&plan.args, p.SubjectID) + "," + addArg(&plan.args, p.KeyID) + ",$1," + addArg(&plan.args, request.Trash) + "," + addArg(&plan.args, t.cat.Digest()) + "," + addArg(&plan.args, rev) +
			",now()+interval '30 minutes',coalesce(array_agg(id ORDER BY ordinal),'{}'),coalesce(array_agg(version ORDER BY ordinal),'{}') FROM matches RETURNING id::text,cardinality(ids),expires_at"
		if err = t.QueryRow(ctx, stmt, plan.args...).Scan(&out.Token, &out.Count, &out.ExpiresAt); err != nil {
			return err
		}
		if out.Count > records.SelectionLimit {
			return records.ErrInvalid
		}
		out.ExpiresAt = out.ExpiresAt.UTC()
		return nil
	})
	if err != nil {
		return records.Selection{}, err
	}
	return out, nil
}

// Lock the token before accepting a command. An expired, consumed or foreign
// token has exactly the same external behavior as an unknown token.
func (t *recordTx) selectionSize(object string, b records.BatchCommand) (int64, error) {
	if b.Token == "" {
		return int64(len(b.Items)), nil
	}
	var count, stored int64
	var digest string
	err := t.QueryRow(t.ctx, `SELECT cardinality(ids),digest,acl_revision FROM `+recordSelections+`
 WHERE id=$1 AND actor=$2 AND key_id=$3 AND object_key=$4 AND trash=$5 AND expires_at>now() AND job_id IS NULL FOR UPDATE`,
		b.Token, t.actor.SubjectID, t.actor.KeyID, object, b.Trash()).Scan(&count, &digest, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, records.ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	rev, err := recordACLRevision(t.ctx, t.Tx)
	if err != nil {
		return 0, err
	}
	if rev != stored || digest != t.cat.Digest() {
		return 0, records.ErrConflict
	}
	return count, nil
}

func (t *recordTx) selectionPage(b records.BatchCommand, jobID string, start, end int64) ([]records.VersionedID, error) {
	if b.Token == "" {
		return b.Items[start:end], nil
	}
	rows, err := t.Query(t.ctx, `SELECT item.id::text,item.version FROM `+recordSelections+` s
 CROSS JOIN LATERAL unnest(s.ids[$2:$3],s.versions[$2:$3]) AS item(id,version)
 WHERE s.id=$1 AND coalesce(s.job_id::text,'')=$4 AND s.actor=$5 AND s.key_id=$6`,
		b.Token, start+1, end, jobID, t.actor.SubjectID, t.actor.KeyID)
	if err != nil {
		return nil, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[records.VersionedID])
	if err == nil && int64(len(items)) != end-start {
		return nil, records.ErrConflict
	}
	return items, err
}
