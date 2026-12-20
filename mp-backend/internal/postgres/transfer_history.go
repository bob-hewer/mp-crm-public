package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/transfer"
)

const transferHistory = recordNamespace + ".transfer_history"

func reconcileTransferHistory(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='transfer_history_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+transferHistory+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 actor uuid NOT NULL REFERENCES `+accountUsers+`(id),
 kind text NOT NULL CHECK(kind IN ('import','export','legacy','restore')),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
 failure text NOT NULL DEFAULT '',
 objects integer NOT NULL DEFAULT 0, catalogs integer NOT NULL DEFAULT 0,
 records integer NOT NULL DEFAULT 0, warnings integer NOT NULL DEFAULT 0);
 CREATE INDEX ON `+transferHistory+`(actor,started_at DESC,id DESC);
 ALTER TABLE `+accountRegistration+` ADD COLUMN transfer_history_store oid;
 UPDATE `+accountRegistration+` SET transfer_history_store='`+transferHistory+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN transfer_history_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(transfer_history_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, transferHistory).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("transfer history was lost or replaced")
	}
	return nil
}

type transferKey struct{}

func (r *RecordRepository) BeginTransfer(ctx context.Context, p access.Principal, kind string) (context.Context, error) {
	var id string
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeTransfer(); err != nil {
			return err
		}
		return t.QueryRow(ctx, `INSERT INTO `+transferHistory+`(actor,kind) VALUES($1,$2) RETURNING id::text`, p.SubjectID, kind).Scan(&id)
	})
	if err != nil {
		return ctx, err
	}
	return context.WithValue(ctx, transferKey{}, id), nil
}

// A failed HTTP response after a successful commit cannot replace the
// accepted result. A direct repository import need not have a web receipt.
func finishTransfer(ctx context.Context, db pgConnection, p access.Principal, total transfer.Totals, code string) error {
	id, ok := ctx.Value(transferKey{}).(string)
	if !ok {
		return nil
	}
	_, err := db.Exec(ctx, `UPDATE `+transferHistory+` SET finished_at=clock_timestamp(),failure=$3,
 objects=$4,catalogs=$5,records=$6,warnings=$7 WHERE id=$1 AND actor=$2 AND finished_at IS NULL`,
		id, p.SubjectID, code, total.Objects, total.Catalogs, total.Records, total.Warnings)
	return err
}

func (r *RecordRepository) FinishTransfer(ctx context.Context, p access.Principal, total transfer.Totals, code string) error {
	return finishTransfer(ctx, r.pool, p, total, code)
}

func (r *RecordRepository) TransferHistory(ctx context.Context, p access.Principal, limit, offset int) ([]transfer.Operation, error) {
	list := []transfer.Operation{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeTransfer(); err != nil {
			return err
		}
		// The request deadline is two minutes. Never infer acceptance from
		// an interrupted request that did not persist an outcome.
		rows, err := t.Query(ctx, `SELECT id::text,kind,started_at,finished_at,failure,objects,catalogs,records,warnings,
 CASE WHEN finished_at IS NULL AND started_at < now()-interval '3 minutes' THEN 'unknown'
 WHEN finished_at IS NULL THEN 'running' WHEN failure<>'' THEN 'failed' ELSE 'succeeded' END
 FROM `+transferHistory+` WHERE actor=$1 ORDER BY started_at DESC,id DESC LIMIT $2 OFFSET $3`, p.SubjectID, limit, offset)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var item transfer.Operation
			if err = rows.Scan(&item.ID, &item.Kind, &item.StartedAt, &item.FinishedAt, &item.Error, &item.Objects, &item.Catalogs, &item.Records, &item.Warnings, &item.State); err != nil {
				return err
			}
			list = append(list, item)
		}
		return rows.Err()
	})
	return list, err
}
