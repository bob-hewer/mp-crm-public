package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const upsertConflicts = recordNamespace + ".upsert_conflicts"

func reconcileUpsertConflicts(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='upsert_conflict_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+upsertConflicts+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 object_key text NOT NULL,reason text NOT NULL,actor uuid NOT NULL REFERENCES `+accountUsers+`(id),
 created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),values jsonb NOT NULL,
 resolved_at timestamptz,resolved_by uuid,target_id uuid,
 CHECK(jsonb_typeof(values)='object'));
 CREATE INDEX ON `+upsertConflicts+`(object_key,created_at,id) WHERE resolved_at IS NULL;
 ALTER TABLE `+accountRegistration+` ADD COLUMN upsert_conflict_store oid;
 UPDATE `+accountRegistration+` SET upsert_conflict_store='`+upsertConflicts+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN upsert_conflict_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(upsert_conflict_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, upsertConflicts).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("upsert conflict storage was lost or replaced")
	}
	return nil
}
