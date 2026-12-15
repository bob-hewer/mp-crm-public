package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const (
	savedViews      = recordNamespace + ".views"
	viewPreferences = recordNamespace + ".view_preferences"
)

// The catalog publication lock serializes installation. An absent marker
// upgrades an earlier installation. Never recreate a lost preferences store.
func reconcileViews(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_views_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+savedViews+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 object_key text NOT NULL,
 owner_id uuid REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
 version bigint NOT NULL CHECK(version>0),
 spec json NOT NULL CHECK(octet_length(spec::text)<=65536));
 CREATE INDEX ON `+savedViews+`(object_key,owner_id);
 CREATE TABLE `+viewPreferences+`(
 object_key text NOT NULL,
 user_id uuid NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
 version bigint NOT NULL CHECK(version>0),
 favorites uuid[] NOT NULL,
 default_id uuid,
 PRIMARY KEY(object_key,user_id));
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_views_store oid[];
 UPDATE `+accountRegistration+` SET record_views_store=ARRAY['`+savedViews+`'::regclass::oid,'`+viewPreferences+`'::regclass::oid] WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_views_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	err := tx.QueryRow(ctx, `SELECT record_views_store=ARRAY[pg_catalog.to_regclass($1)::oid,pg_catalog.to_regclass($2)::oid]
 FROM `+accountRegistration+` WHERE singleton`, savedViews, viewPreferences).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return errors.New("record view storage was lost or replaced")
	}
	return reconcileBoardOrder(ctx, tx)
}
