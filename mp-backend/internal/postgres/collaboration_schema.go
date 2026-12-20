package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

const (
	recordComments  = recordNamespace + ".comments"
	commentUploads  = recordNamespace + ".comment_uploads"
	recordFavorites = recordNamespace + ".favorites"
	recordInbox     = recordNamespace + ".inbox"
	commentChanges  = recordNamespace + ".comment_changes"
	personalChanges = recordNamespace + ".personal_changes"
)

// Global record identities outlive trash. Purging one must remove the
// discussion and personal references before that UUID can ever be reused.
var collaborationDDL = `
CREATE TABLE ` + recordComments + ` (
 id uuid PRIMARY KEY,
 record_id uuid NOT NULL REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 author_id uuid NOT NULL REFERENCES ` + accountUsers + `,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 body text NOT NULL,
 mentions uuid[] NOT NULL,
 reply_to uuid,
 body_format jsonb,
 UNIQUE(record_id,id),
 FOREIGN KEY(record_id,reply_to) REFERENCES ` + recordComments + `(record_id,id));
CREATE INDEX ON ` + recordComments + `(record_id,created_at,id);
CREATE TABLE ` + commentUploads + ` (
 file_id uuid PRIMARY KEY,
 record_id uuid NOT NULL REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES ` + accountUsers + `,
 comment_id uuid,
 ordinal integer,
 CHECK((comment_id IS NULL)=(ordinal IS NULL)),
 UNIQUE(comment_id,ordinal),
 FOREIGN KEY(record_id,comment_id) REFERENCES ` + recordComments + `(record_id,id) ON DELETE CASCADE);
CREATE INDEX ON ` + commentUploads + `(record_id);
CREATE TABLE ` + recordFavorites + ` (
 recipient_id uuid NOT NULL REFERENCES ` + accountUsers + ` ON DELETE CASCADE,
 record_id uuid NOT NULL REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(recipient_id,record_id));
CREATE INDEX ON ` + recordFavorites + `(record_id,recipient_id);
CREATE INDEX ON ` + recordFavorites + `(recipient_id,created_at,record_id);
CREATE TABLE ` + recordInbox + ` (
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 recipient_id uuid NOT NULL REFERENCES ` + accountUsers + ` ON DELETE CASCADE,
 record_id uuid NOT NULL REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 category text NOT NULL CHECK(category IN ('mention','reply','favorite')),
 comment_id uuid,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 read_at timestamptz,
 dismissed_at timestamptz,
 CHECK(category='favorite' OR comment_id IS NOT NULL),
 FOREIGN KEY(record_id,comment_id) REFERENCES ` + recordComments + `(record_id,id) ON DELETE CASCADE,
 UNIQUE(recipient_id,comment_id));
CREATE INDEX ON ` + recordInbox + `(recipient_id,created_at,id) WHERE dismissed_at IS NULL;
CREATE INDEX ON ` + recordInbox + `(record_id,comment_id);
CREATE TABLE ` + commentChanges + ` (
 record_id uuid PRIMARY KEY REFERENCES ` + accountIdentities + ` ON DELETE CASCADE,
 comment_id uuid NOT NULL REFERENCES ` + recordComments + ` ON DELETE CASCADE);
CREATE TABLE ` + personalChanges + ` (
 recipient_id uuid PRIMARY KEY REFERENCES ` + accountUsers + ` ON DELETE CASCADE,
 revision bigint NOT NULL CHECK(revision>0));
ALTER TABLE ` + accountRegistration + ` ADD COLUMN collaboration_store oid[];`

// Catalog publication serializes installation. A partial restore must not
// silently discard existing comments, attachment ownership or inbox state.
func reconcileCollaboration(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='collaboration_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	stores := []string{recordComments, commentUploads, recordFavorites, recordInbox, commentChanges, personalChanges}
	const physicalIDs = `ARRAY(SELECT pg_catalog.to_regclass(name)::oid FROM unnest($1::text[]) name)`
	if !installed {
		if !migrate {
			return migrationNeeded("collaboration storage")
		}
		if _, err := tx.Exec(ctx, collaborationDDL); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE `+accountRegistration+` SET collaboration_store=`+physicalIDs+` WHERE singleton`, stores); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `ALTER TABLE `+accountRegistration+` ALTER COLUMN collaboration_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT collaboration_store=`+physicalIDs+` FROM `+accountRegistration+` WHERE singleton`, stores).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("collaboration storage was lost or replaced")
	}
	// Keep old bodies, replies and attachments intact across both upgrades.
	for _, column := range []struct {
		name, sqlType, definition string
		required                  bool
	}{
		{"body_format", "jsonb", "jsonb", false},
		{"version", "int8", "bigint NOT NULL DEFAULT 1", true},
		{"status", "text", `text NOT NULL DEFAULT 'posted' CHECK(status IN ('posted','deleted','hidden'));
 CREATE INDEX ON ` + recordComments + `(reply_to) WHERE status <> 'hidden'`, true},
	} {
		var compatible bool
		err := tx.QueryRow(ctx, `SELECT atttypid=$3::regtype AND attnotnull=$4
 FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attname=$2 AND NOT attisdropped`, recordComments, column.name, "pg_catalog."+column.sqlType, column.required).Scan(&compatible)
		if errors.Is(err, pgx.ErrNoRows) {
			if !migrate {
				return migrationNeeded("comment " + column.name)
			}
			if _, err = tx.Exec(ctx, "ALTER TABLE "+recordComments+" ADD COLUMN "+column.name+" "+column.definition); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if !compatible {
			return errors.New("incompatible comment storage: " + column.name)
		}
	}
	return nil
}
