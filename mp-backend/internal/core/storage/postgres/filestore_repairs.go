package storagepg

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

const fileColumns = `f.id::text,f.purpose,f.size,f.sha256,f.primary_id,coalesce(f.replica_id,''),f.primary_ready,f.replica_ready,f.blob_key,coalesce(f.folder_id::text,'')`
const fileSelect = `SELECT ` + fileColumns + ` FROM mpcrm_filestore.files f WHERE f.id=$1`

func fileFields(f *storage.File) []any {
	return []any{&f.ID, &f.Purpose, &f.Size, &f.SHA256, &f.PrimaryID, &f.ReplicaID, &f.PrimaryReady, &f.ReplicaReady, &f.BlobKey, &f.FolderID}
}
func getStoredFile(row Row, extra ...any) (storage.File, error) {
	var f storage.File
	if err := row.Scan(append(fileFields(&f), extra...)...); err != nil {
		return storage.File{}, fileStoreError(err)
	}
	if !f.ValidBlobKey() {
		return storage.File{}, storage.ErrInvalid
	}
	return f, nil
}
func (s *FileStore) GetFile(ctx context.Context, id string) (storage.File, error) {
	if !identity.Valid(id) {
		return storage.File{}, storage.ErrInvalid
	}
	return getStoredFile(s.db.QueryRow(ctx, fileSelect, id))
}

// CommitFile takes the assignment captured before transfer. Changing an
// assignment while an upload is in flight must not relabel an already written copy.
func (s *FileStore) CommitFile(ctx context.Context, f storage.File) (bool, error) {
	if !f.ValidBlobKey() || f.Size < 0 || f.Size > fieldtypes.MaxSafeInteger {
		return false, storage.ErrInvalid
	}
	if f.PrimaryID == "" || f.PrimaryID == f.ReplicaID || (!f.PrimaryReady && !f.ReplicaReady) || (f.ReplicaID == "" && f.ReplicaReady) {
		return false, storage.ErrInvalid
	}
	if len(f.SHA256) != 64 || f.SHA256 != strings.ToLower(f.SHA256) {
		return false, storage.ErrInvalid
	}
	if _, err := hex.DecodeString(f.SHA256); err != nil {
		return false, storage.ErrInvalid
	}
	var first bool
	err := s.db.Transaction(ctx, func(tx Transaction) error {
		_, err := tx.Exec(ctx, `INSERT INTO mpcrm_filestore.files(id,purpose,size,sha256,primary_id,replica_id,primary_ready,replica_ready,blob_key,folder_id)
 VALUES($1,$2,$3,$4,$5,nullif($6,''),$7,$8,$9,nullif($10,'')::uuid)`, f.ID, f.Purpose, f.Size, f.SHA256, f.PrimaryID, f.ReplicaID, f.PrimaryReady, f.ReplicaReady, f.BlobKey, f.FolderID)
		if err != nil {
			return fileStoreError(err)
		}
		if _, err = tx.Exec(ctx, `DELETE FROM mpcrm_filestore.pending_uploads WHERE id=$1`, f.ID); err != nil {
			return err
		}
		switch {
		case !f.PrimaryReady:
			first, err = enqueueFileRepair(ctx, tx, f, f.PrimaryID)
		case f.ReplicaID != "" && !f.ReplicaReady:
			first, err = enqueueFileRepair(ctx, tx, f, f.ReplicaID)
		}
		return err
	})
	return first && err == nil, err
}

// File rows serialize readiness changes; the connection row serializes starts
// and closures of incidents across different files. NO KEY UPDATE is compatible
// with foreign key checks on concurrent inserts into files. Always lock the file
// before the connection, then the job, so repair and read-report paths agree.
func lockFileDestination(ctx context.Context, tx Transaction, id string) error {
	var found string
	return fileStoreError(tx.QueryRow(ctx, `SELECT id FROM mpcrm_filestore.connections WHERE id=$1 FOR NO KEY UPDATE`, id).Scan(&found))
}
func enqueueFileRepair(ctx context.Context, tx Transaction, f storage.File, target string) (bool, error) {
	if err := lockFileDestination(ctx, tx, target); err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO mpcrm_filestore.incidents(purpose,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, f.Purpose, target)
	if err != nil {
		return false, err
	}
	jobID, err := tx.EnqueueRepair(ctx)
	if err != nil {
		return false, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO mpcrm_filestore.repairs(file_id,target_id,purpose,job_id) VALUES($1,$2,$3,$4)`, f.ID, target, f.Purpose, jobID)
	return tag == 1, err
}
func (s *FileStore) MarkMissing(ctx context.Context, id, target, expectedBlobKey string) (bool, error) {
	if !identity.Valid(id) || target == "" {
		return false, storage.ErrInvalid
	}
	var first bool
	err := s.db.Transaction(ctx, func(tx Transaction) error {
		f, err := getStoredFile(tx.QueryRow(ctx, fileSelect+` FOR UPDATE`, id))
		if err != nil {
			return err
		}
		if target != f.PrimaryID && target != f.ReplicaID {
			return storage.ErrInvalid
		}
		// A read started before relocation can fail after the previous copy is removed.
		if f.BlobKey != expectedBlobKey {
			return nil
		}
		if target == f.PrimaryID && !f.PrimaryReady || target == f.ReplicaID && !f.ReplicaReady {
			return nil
		}
		if _, err = tx.Exec(ctx, `UPDATE mpcrm_filestore.files SET primary_ready=primary_ready AND primary_id<>$2,replica_ready=replica_ready AND replica_id IS DISTINCT FROM $2 WHERE id=$1`, id, target); err != nil {
			return err
		}
		first, err = enqueueFileRepair(ctx, tx, f, target)
		return err
	})
	return first && err == nil, err
}

func (s *FileStore) RepairForJob(ctx context.Context, id string) (storage.Repair, error) {
	var r storage.Repair
	if !identity.Valid(id) {
		return r, storage.ErrInvalid
	}
	row := s.db.QueryRow(ctx, `SELECT `+fileColumns+`,r.target_id FROM mpcrm_filestore.repairs r JOIN mpcrm_filestore.files f ON f.id=r.file_id WHERE r.job_id=$1`, id)
	var err error
	r.File, err = getStoredFile(row, &r.TargetID)
	return r, err
}
func (s *FileStore) CompleteJobRepair(ctx context.Context, j jobs.Job, r storage.Repair) error {
	return s.db.Transaction(ctx, func(tx Transaction) error {
		if err := tx.LockJob(ctx, j); err != nil {
			return err
		}
		f, err := getStoredFile(tx.QueryRow(ctx, fileSelect+` FOR UPDATE`, r.File.ID))
		if err != nil {
			return err
		}
		if f.BlobKey != r.File.BlobKey {
			return storage.ErrLeaseLost
		}
		if err := lockFileDestination(ctx, tx, r.TargetID); err != nil {
			return err
		}
		n, err := tx.Exec(ctx, `DELETE FROM mpcrm_filestore.repairs WHERE job_id=$1 AND file_id=$2 AND target_id=$3`, j.ID, f.ID, r.TargetID)
		if err != nil {
			return err
		}
		if n == 0 {
			return storage.ErrNotFound
		}
		if _, err = tx.Exec(ctx, `UPDATE mpcrm_filestore.files SET primary_ready=primary_ready OR primary_id=$2,replica_ready=replica_ready OR replica_id IS NOT DISTINCT FROM $2 WHERE id=$1`, f.ID, r.TargetID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM mpcrm_filestore.incidents i WHERE purpose=$1 AND target_id=$2 AND NOT EXISTS(SELECT FROM mpcrm_filestore.repairs j WHERE j.purpose=i.purpose AND j.target_id=i.target_id)`, f.Purpose, r.TargetID)
		if err != nil {
			return err
		}
		return tx.FinishRepair(ctx, j)
	})
}

// MigratedRepairJobIDs is the storage-owned source of UUIDs for the
// PostgreSQL queue adapter's single INSERT during the legacy upgrade.
const MigratedRepairJobIDs = `SELECT job_id FROM mpcrm_filestore.repairs`

// Upgrade the earlier private queue under its installation lock. PostgreSQL
// assigns a different UUID to each existing row. Both schemas change in this
// transaction; an insertion failure leaves the old leases and incidents intact.
func checkRepairJobs(ctx context.Context, tx Transaction, migrate bool) error {
	var installed, legacy bool
	if err := tx.QueryRow(ctx, `SELECT bool_or(attname='job_id'),count(*) FILTER(WHERE attname IN ('due','token','attempts'))=3
 FROM pg_attribute WHERE attrelid='mpcrm_filestore.repairs'::regclass AND NOT attisdropped`).Scan(&installed, &legacy); err != nil || installed {
		return err
	}
	if !legacy {
		return errors.New("incomplete file repair database")
	}
	if !migrate {
		return ErrMigrationRequired
	}
	if _, err := tx.Exec(ctx, `ALTER TABLE mpcrm_filestore.repairs
 ADD COLUMN job_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
 DROP COLUMN due, DROP COLUMN token, DROP COLUMN attempts;
 ALTER TABLE mpcrm_filestore.repairs ALTER COLUMN job_id DROP DEFAULT`); err != nil {
		return err
	}
	return tx.EnqueueMigratedRepairs(ctx)
}

func (s *FileStore) RepairStatus(ctx context.Context, purpose, target string) (int64, bool, error) {
	var n int64
	var unavailable bool
	err := s.db.QueryRow(ctx, `SELECT count(*),coalesce(bool_or(i.warned OR i.first_failure<=clock_timestamp()-interval '1 hour'),false) FROM mpcrm_filestore.repairs j JOIN mpcrm_filestore.incidents i USING(purpose,target_id) WHERE j.purpose=$1 AND j.target_id=$2`, purpose, target).Scan(&n, &unavailable)
	return n, unavailable, err
}
func (s *FileStore) ListIncidents(ctx context.Context) ([]storage.Incident, error) {
	rows, err := s.db.Query(ctx, `SELECT j.purpose,j.file_id::text,j.target_id,i.first_failure,i.warned OR i.first_failure<=clock_timestamp()-interval '1 hour' FROM mpcrm_filestore.repairs j JOIN mpcrm_filestore.incidents i USING(purpose,target_id) ORDER BY i.first_failure,j.file_id,j.target_id`)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row Row) (storage.Incident, error) {
		var i storage.Incident
		err := row.Scan(&i.Purpose, &i.FileID, &i.TargetID, &i.FirstFailure, &i.Warning)
		return i, err
	})
}

// ClaimWarning checks incident age directly. It does not scan the per-file
// backlog or wait for a repair to finish. Separate leases allow another logger
// to retry after an interrupted delivery. PostgreSQL owns the age and expiry.
func (s *FileStore) ClaimWarning(ctx context.Context, now time.Time, lease time.Duration) (storage.Warning, error) {
	var w storage.Warning
	if now.IsZero() || lease <= 0 {
		return w, storage.ErrInvalid
	}
	const query = `WITH candidate AS (
  SELECT purpose,target_id FROM mpcrm_filestore.incidents
  WHERE NOT warned AND first_failure<=statement_timestamp()-interval '1 hour'
   AND (warning_until IS NULL OR warning_until<=statement_timestamp())
  ORDER BY first_failure,purpose,target_id LIMIT 1 FOR UPDATE SKIP LOCKED)
 UPDATE mpcrm_filestore.incidents i SET warning_token=$1,warning_until=statement_timestamp()+$2::interval
 FROM candidate c WHERE i.purpose=c.purpose AND i.target_id=c.target_id
 RETURNING i.purpose,i.target_id,i.warning_token,i.first_failure`
	err := s.db.QueryRow(ctx, query, rand.Text(), lease).Scan(&w.Purpose, &w.TargetID, &w.Token, &w.FirstFailure)
	return w, fileStoreError(err)
}

func (s *FileStore) AcknowledgeWarning(ctx context.Context, w storage.Warning) error {
	if !storage.ValidPurpose(w.Purpose) || w.TargetID == "" || w.Token == "" {
		return storage.ErrInvalid
	}
	tag, err := s.db.Exec(ctx, `UPDATE mpcrm_filestore.incidents SET warned=true,warning_token=NULL,warning_until=NULL
 WHERE purpose=$1 AND target_id=$2 AND warning_token=$3 AND warning_until>clock_timestamp()`, w.Purpose, w.TargetID, w.Token)
	if err != nil {
		return err
	}
	if tag != 1 {
		return storage.ErrLeaseLost
	}
	return nil
}
