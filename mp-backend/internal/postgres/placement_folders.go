package postgres

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"mpcrm/internal/core/storage"
)

const recordFolders = recordNamespace + ".attachment_folders"

// The reservation includes the object label because two objects can share
// one physical parent. Every variant and connection uses the same spelling.
func reconcileRecordFolders(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, recordFolders).Scan(&installed); err != nil || installed {
		return err
	}
	_, err := tx.Exec(ctx, `CREATE TABLE `+recordFolders+` (
 folder text PRIMARY KEY, folded text NOT NULL UNIQUE, base_key text NOT NULL, record_id uuid NOT NULL,
 destinations text[] NOT NULL, blocked boolean NOT NULL DEFAULT false,
 check_after timestamptz, cleanup_token uuid);
 CREATE UNIQUE INDEX ON `+recordFolders+`(record_id,base_key) WHERE NOT blocked;
 CREATE INDEX ON `+recordFolders+`(check_after) WHERE check_after IS NOT NULL;
 ALTER TABLE `+recordUploads+` ADD COLUMN live_folder text REFERENCES `+recordFolders+`(folder),
 ADD COLUMN alternate_folder text REFERENCES `+recordFolders+`(folder),
 ADD COLUMN copy_started boolean NOT NULL DEFAULT false;
 UPDATE `+recordUploads+` SET copy_started=true WHERE alternate_key<>'';
 CREATE INDEX ON `+recordUploads+`(live_folder) WHERE live_folder IS NOT NULL;
 CREATE INDEX ON `+recordUploads+`(alternate_folder) WHERE alternate_folder IS NOT NULL;
 CREATE FUNCTION `+recordNamespace+`.release_attachment_folder() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
  UPDATE `+recordFolders+` SET check_after=statement_timestamp()
   WHERE folder IN (OLD.live_folder,OLD.alternate_folder)
   AND (TG_OP='DELETE' OR (folder IS DISTINCT FROM NEW.live_folder AND folder IS DISTINCT FROM NEW.alternate_folder));
  RETURN NULL;
 END$$;
 CREATE TRIGGER release_attachment_folder AFTER UPDATE OF live_folder,alternate_folder OR DELETE ON `+recordUploads+`
 FOR EACH ROW WHEN (OLD.live_folder IS NOT NULL OR OLD.alternate_folder IS NOT NULL)
 EXECUTE FUNCTION `+recordNamespace+`.release_attachment_folder();`)
	return err
}

func foldFolder(name string) string {
	return cases.Fold().String(norm.NFC.String(name))
}

func (t *recordTx) reserveRecordFolder(u storage.Upload, base string) (string, error) {
	targets := []string{u.File.PrimaryID}
	if u.File.ReplicaID != "" {
		targets = append(targets, u.File.ReplicaID)
	}
	key := foldFolder(base)
	var folder string
	var removing bool
	err := t.QueryRow(t.ctx, `SELECT folder,cleanup_token IS NOT NULL FROM `+recordFolders+` WHERE record_id=$1 AND base_key=$2 AND NOT blocked FOR UPDATE`, u.RecordID, key).Scan(&folder, &removing)
	if err == nil {
		if removing {
			return "", storage.ErrConflict
		}
		_, err = t.Exec(t.ctx, `UPDATE `+recordFolders+` SET destinations=ARRAY(SELECT DISTINCT unnest(destinations || $2::text[])),check_after=NULL WHERE folder=$1 AND (check_after IS NOT NULL OR NOT destinations @> $2::text[])`, folder, targets)
		return folder, err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	// The folder key, not the UUID prefix, is unique. In case two records
	// share the first eight digits extend the suffix on the newcomer only.
	hex := strings.ToUpper(strings.ReplaceAll(u.RecordID, "-", ""))
	for _, n := range []int{0, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32} {
		folder = base
		if n != 0 {
			folder += " - " + hex[:n]
		}
		tag, err := t.Exec(t.ctx, `INSERT INTO `+recordFolders+` (folder,folded,base_key,record_id,destinations,check_after)
 VALUES($1,$2,$3,$4,$5,statement_timestamp()) ON CONFLICT(folded) DO NOTHING`, folder, foldFolder(folder), key, u.RecordID, targets)
		if err != nil {
			return "", err
		}
		if tag.RowsAffected() != 0 {
			return folder, nil
		}
	}
	return "", storage.ErrConflict
}

type folderCleanup struct {
	path, owner, token string
	destinations       []string
}

// Check both locations, including detached uploads still awaiting physical
// cleanup. A cleanup token bars reuse while the provider call is in flight.
func (t *recordTx) claimFolderCleanup(c *folderCleanup) (bool, error) {
	var held bool
	err := t.QueryRow(t.ctx, `SELECT folder,record_id::text,destinations,
 EXISTS(SELECT FROM `+recordUploads+` WHERE live_folder=f.folder OR alternate_folder=f.folder)
 FROM `+recordFolders+` f WHERE check_after<=statement_timestamp() ORDER BY check_after,folder LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&c.path, &c.owner, &c.destinations, &held)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if held {
		_, err = t.Exec(t.ctx, `UPDATE `+recordFolders+` SET check_after=NULL WHERE folder=$1`, c.path)
		return true, err
	}
	err = t.QueryRow(t.ctx, `UPDATE `+recordFolders+` SET cleanup_token=pg_catalog.gen_random_uuid(),check_after=clock_timestamp()+$2::interval WHERE folder=$1 RETURNING cleanup_token::text`, c.path, fileOperationLease).Scan(&c.token)
	return true, err
}

// No upload was written before the first marker check. No owned folder
// with live data can be abandoned on the strength of a provider response.
func (c placementClaim) rejectForeignFolder(ctx context.Context, r *RecordRepository, target string) error {
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE `+recordUploads+` SET alternate_folder=NULL,alternate_key='',move_token=NULL,move_until=NULL
 WHERE id=$1 AND move_token=$2 AND NOT copy_started AND move_until>clock_timestamp()`, c.file.ID, c.token)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return storage.ErrConflict
		}
		tag, err = tx.Exec(ctx, `UPDATE `+recordFolders+` SET blocked=true WHERE folder=$1
 AND NOT EXISTS(SELECT FROM `+recordUploads+` WHERE live_folder=$1 AND
 (meta->>'primaryId'=$2 OR meta->>'replicaId'=$2))`, c.folder, target)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return storage.ErrConflict
		}
		// Previously bound files may have different assignments. Keep their
		// destinations and schedule the same new name for the whole record.
		_, err = tx.Exec(ctx, `UPDATE `+recordUploads+` SET placement_due=statement_timestamp()
 WHERE live_folder=$1 AND bound_to IS NOT NULL AND NOT deleting`, c.folder)
		return err
	})
}
