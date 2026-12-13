package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const recordMerges = recordNamespace + ".record_merges"

// Keep the fact of the transfer even after both business rows are gone.
// Never retain a copy of the deleted fields in the merge journal.
func reconcileRecordMerges(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_merge_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+recordMerges+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 object_key text NOT NULL,actor uuid NOT NULL REFERENCES `+accountUsers+`(id),
 merged_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
 source_id uuid NOT NULL,target_id uuid NOT NULL,
 source_version bigint NOT NULL,target_version bigint NOT NULL,
 linked integer NOT NULL CHECK(linked >= 0),
 CHECK(source_id <> target_id));
 CREATE INDEX ON `+recordMerges+`(target_id,merged_at);
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_merge_store oid;
 UPDATE `+accountRegistration+` SET record_merge_store='`+recordMerges+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_merge_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_merge_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, recordMerges).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record merge journal was lost or replaced")
	}
	return nil
}
