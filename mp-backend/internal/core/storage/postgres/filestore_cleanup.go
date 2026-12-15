package storagepg

import (
	"context"
	"slices"

	"mpcrm/internal/core/storage"
)

// RepairFileLookup supplies the file identity for the host's repair lease.
const RepairFileLookup = `SELECT file_id FROM mpcrm_filestore.repairs WHERE job_id=$1`

func PinUpload(ctx context.Context, tx Transaction, f storage.File) error {
	_, err := tx.Exec(ctx, `INSERT INTO mpcrm_filestore.pending_uploads(id,primary_id,replica_id)
 VALUES($1,$2,NULLIF($3,''))`, f.ID, f.PrimaryID, f.ReplicaID)
	return err
}

// ForgetUpload runs only after every intended copy has been removed. The
// record registry's deletion token fences this transaction against repair.
// Job delivery after removal is harmless, RepairForJob returns ErrNotFound.
func ForgetUpload(ctx context.Context, tx Transaction, f storage.File) error {
	rows, err := tx.Query(ctx, `SELECT id FROM mpcrm_filestore.files WHERE id=$1 FOR UPDATE`, f.ID)
	if err != nil {
		return err
	}
	committed := rows.Next()
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if committed {
		if err := clearFileRepairs(ctx, tx, f); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM mpcrm_filestore.files WHERE id=$1`, f.ID); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `DELETE FROM mpcrm_filestore.pending_uploads WHERE id=$1`, f.ID)
	return err
}

// Caller holds the file row. Any outstanding repair job becomes a no-op.
func clearFileRepairs(ctx context.Context, tx Transaction, f storage.File) error {
	targets := []string{f.PrimaryID}
	if f.ReplicaID != "" {
		targets = append(targets, f.ReplicaID)
	}
	slices.Sort(targets)
	for _, id := range targets {
		if err := lockFileDestination(ctx, tx, id); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM mpcrm_filestore.repairs WHERE file_id=$1`, f.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM mpcrm_filestore.incidents i WHERE purpose=$1 AND target_id=ANY($2::text[])
 AND NOT EXISTS(SELECT FROM mpcrm_filestore.repairs r WHERE r.purpose=i.purpose AND r.target_id=i.target_id)`, f.Purpose, targets); err != nil {
		return err
	}
	return nil
}
