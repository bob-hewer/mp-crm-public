package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const recordUploads = recordNamespace + ".uploads"

// A physical key can be written before the storage service has committed
// its receipt. Register it first. Absence of the registry must never turn
// previously private attachments into general-purpose storage objects.
func reconcileUploads(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='upload_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if installed {
		var valid bool
		if err := tx.QueryRow(ctx, `SELECT coalesce(upload_store=pg_catalog.to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, recordUploads).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return errors.New("record upload registry missing or replaced")
		}
		return nil
	}
	_, err := tx.Exec(ctx, `CREATE TABLE `+recordUploads+` (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL, owner_key text NOT NULL DEFAULT '',
 object_key text NOT NULL,field_key text NOT NULL, requested_id uuid, draft_id uuid,
 bound_to uuid REFERENCES `+accountIdentities+`(id) ON DELETE SET NULL,
 file_name text NOT NULL DEFAULT '',variant text NOT NULL DEFAULT '',original uuid,
 image jsonb,meta jsonb NOT NULL,
 ready boolean NOT NULL DEFAULT false, deleting boolean NOT NULL DEFAULT false,
 repair_until timestamptz, cleanup_after timestamptz, cleanup_token uuid,
 expires_at timestamptz DEFAULT now()+interval '24 hours',
 CHECK((bound_to IS NULL)=(expires_at IS NOT NULL)));
 CREATE INDEX ON `+recordUploads+`(expires_at,id) WHERE expires_at IS NOT NULL;
 CREATE INDEX ON `+recordUploads+`(bound_to,field_key) WHERE bound_to IS NOT NULL;
 CREATE INDEX ON `+recordUploads+`(draft_id) WHERE draft_id IS NOT NULL;
 CREATE INDEX ON `+recordUploads+`(original) WHERE original IS NOT NULL;
 CREATE FUNCTION `+recordNamespace+`.detach_upload() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
  NEW.expires_at:=statement_timestamp();
  RETURN NEW;
 END$$;
 CREATE TRIGGER expire_detached_upload BEFORE UPDATE OF bound_to ON `+recordUploads+` FOR EACH ROW
 WHEN (OLD.bound_to IS NOT NULL AND NEW.bound_to IS NULL) EXECUTE FUNCTION `+recordNamespace+`.detach_upload();
 ALTER TABLE `+accountRegistration+` ADD COLUMN upload_store oid;
 UPDATE `+accountRegistration+` SET upload_store='`+recordUploads+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN upload_store SET NOT NULL;`)
	return err
}
