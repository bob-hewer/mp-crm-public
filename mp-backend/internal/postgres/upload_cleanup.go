package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
)

const (
	uploadCleanupSchedule = "d8f219e8-0e91-44fb-a768-698080091b60"
	UploadCleanupKind     = "upload_cleanup"
	// A repair verifies up to two destinations and writes one copy. Bound
	// the entire transfer to less than the SQL lease, including both reads.
	fileOperationTimeout = 16 * time.Minute
	fileOperationLease   = 20 * time.Minute
)

func (r *JobRepository) EnsureUploadCleanup(ctx context.Context) error {
	return r.ensureMaintenance(ctx, uploadCleanupSchedule, UploadCleanupKind, "*/15 * * * *")
}

// FileRepair coordinates background repair with detachment and expiry.
// The upload row serializes claiming either operation. A rejected or dead
// worker cannot extend the lease once cleanup has marked the file deleting.
// Regular storage files have no record attachment and keep the normal path.
func (r *RecordRepository) FileRepair(files *storage.Service) jobs.Handler {
	return func(ctx context.Context, j jobs.Job) (jobs.Step, error) {
		work, cancel := context.WithTimeout(ctx, fileOperationTimeout)
		defer cancel()
		claim, err := r.claimRepair(work, j)
		if err == nil && !claim.allowed && claim.draft.ID != "" {
			// A staged file can outlive its SQL deadline. Consult Redis outside
			// the transaction, then recheck both the job and upload before I/O.
			if err = r.refreshDraftUploads(work, claim.owner, claim.draft); err == nil {
				claim, err = r.claimRepair(work, j)
			}
		}
		if err != nil {
			return jobs.Step{}, errors.Join(jobs.ErrKeepRetrying, err)
		}
		if !claim.allowed {
			if claim.draft.ID != "" {
				return jobs.Step{}, jobs.ErrKeepRetrying
			}
			return jobs.Step{Done: true}, nil
		}
		return files.RepairJob(work, j)
	}
}

type repairClaim struct {
	allowed bool
	owner   string
	draft   records.Ref
}

func (r *RecordRepository) claimRepair(ctx context.Context, j jobs.Job) (repairClaim, error) {
	var claim repairClaim
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := LockJobTx(ctx, tx, j); err != nil {
			return err
		}
		// Lock first so the lease decision sees a concurrent move even
		// when this transaction had to wait for the other claimant.
		var moving bool
		var fileID string
		err := tx.QueryRow(ctx, `SELECT id::text,owner_id::text,object_key,coalesce(draft_id::text,''),
 NOT deleting AND (expires_at IS NULL OR expires_at>statement_timestamp()),
 coalesce(move_until>statement_timestamp(),false) OR
 (bound_to IS NOT NULL AND alternate_key<>'' AND coalesce(placement_due<=statement_timestamp(),false))
 FROM `+recordUploads+` WHERE id IN (`+storagepg.RepairFileLookup+`) FOR UPDATE`, j.ID).Scan(
			&fileID, &claim.owner, &claim.draft.Object, &claim.draft.ID, &claim.allowed, &moving)
		if err == nil && moving {
			return jobs.ErrKeepRetrying
		}
		if err == nil && claim.allowed {
			_, err = tx.Exec(ctx, `UPDATE `+recordUploads+` SET repair_until=greatest(repair_until,clock_timestamp()+$2::interval) WHERE id=$1`, fileID, fileOperationLease)
			return err
		}
		if errors.Is(err, pgx.ErrNoRows) {
			// Ordinary files need no upload lease. A removed repair is a
			// harmless no-op in the storage service.
			claim.allowed = true
			return nil
		}
		return err
	})
	return claim, err
}

type blobRemover interface {
	RemoveBlobs(context.Context, storage.File) error
}

type uploadClaim struct {
	alternate string
	file      storage.File
	token     string
}

// Leave no database transaction or borrowed connection open during provider
// I/O. A crash or partial deletion leaves the immutable provider IDs and
// deletion state in place for an idempotent retry.
func (r *RecordRepository) claimUpload(ctx context.Context, j jobs.Job) (uploadClaim, error) {
	var claim uploadClaim
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := LockJobTx(ctx, tx, j); err != nil {
			return err
		}
		var id string
		err := tx.QueryRow(ctx, `WITH candidate AS (
 SELECT id FROM `+recordUploads+` candidate_upload WHERE draft_id IS NULL AND expires_at<=statement_timestamp() AND bound_to IS NULL
 AND NOT EXISTS(SELECT FROM `+commentUploads+` WHERE file_id=candidate_upload.id AND comment_id IS NOT NULL)
 AND (repair_until IS NULL OR repair_until<=statement_timestamp())
 AND (move_until IS NULL OR move_until<=statement_timestamp())
 AND (cleanup_after IS NULL OR cleanup_after<=statement_timestamp())
 ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
 UPDATE `+recordUploads+` u SET deleting=true,cleanup_after=clock_timestamp()+$1::interval,
 cleanup_token=pg_catalog.gen_random_uuid()
 FROM candidate c WHERE u.id=c.id RETURNING u.id::text,u.cleanup_token::text,u.meta,CASE WHEN u.copy_started THEN u.alternate_key ELSE '' END`, fileOperationLease).Scan(&id, &claim.token, &claim.file, &claim.alternate)
		if err != nil {
			return err
		}
		if claim.file.ID != id || claim.file.Purpose != storage.Files || claim.file.PrimaryID == "" {
			return storage.ErrInvalid
		}
		return nil
	})
	return claim, err
}

func (r *RecordRepository) UploadCleanup(files blobRemover) jobs.Handler {
	return func(ctx context.Context, j jobs.Job) (jobs.Step, error) {
		if j.Group != bulk.Group || j.Kind != UploadCleanupKind || j.ScheduleID != uploadCleanupSchedule || j.SubjectID != "" {
			return jobs.Step{}, jobs.ErrPermanent
		}
		work, cancel := context.WithTimeout(ctx, fileOperationTimeout)
		defer cancel()
		if advanced, err := r.reviewStagedDraft(work); err != nil || advanced {
			return jobs.Step{}, err
		}
		claim, err := r.claimUpload(work, j)
		if errors.Is(err, pgx.ErrNoRows) {
			return jobs.Step{Done: true}, nil
		}
		if err != nil {
			return jobs.Step{}, err
		}
		// Detachment can interrupt a copy or the retirement of an old key.
		if claim.alternate != "" {
			other := claim.file
			other.BlobKey = claim.alternate
			other.FolderID = "" // The alternate can belong to a different record or staging.
			if err := files.RemoveBlobs(work, other); err != nil {
				return jobs.Step{}, err
			}
		}
		if err := files.RemoveBlobs(work, claim.file); err != nil {
			return jobs.Step{}, err
		}
		if err := jobs.BeginAtomicStep(ctx); err != nil {
			return jobs.Step{}, err
		}
		step := jobs.Step{Processed: 1}
		err = pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
			if err := reserveJobFinish(ctx, tx, j); err != nil {
				return err
			}
			tag, err := tx.Exec(ctx, `DELETE FROM `+recordUploads+`
 WHERE id=$1 AND deleting AND cleanup_token=$2 AND bound_to IS NULL`, claim.file.ID, claim.token)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return jobs.ErrLeaseLost
			}
			if _, err := tx.Exec(ctx, `DELETE FROM `+commentUploads+` WHERE file_id=$1 AND comment_id IS NULL`, claim.file.ID); err != nil {
				return err
			}
			if err := storagepg.ForgetUpload(ctx, storageTx{storageDB{tx}, tx}, claim.file); err != nil {
				return err
			}
			return finishReservedJobTx(ctx, tx, j, step)
		})
		if err != nil {
			return jobs.Step{}, err
		}
		step.Committed = true
		return step, nil
	}
}

// Redis expiry slides when an editor returns to the form. Check a single
// elapsed SQL deadline without holding a connection across the Redis call.
// The conditional update loses to a concurrent bind or explicit discard.
func (r *RecordRepository) reviewStagedDraft(ctx context.Context) (bool, error) {
	var owner string
	var ref records.Ref
	err := r.pool.QueryRow(ctx, `SELECT owner_id::text,object_key,draft_id::text FROM `+recordUploads+` WHERE draft_id IS NOT NULL AND expires_at<=statement_timestamp() ORDER BY expires_at,id LIMIT 1`).Scan(&owner, &ref.Object, &ref.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, r.refreshDraftUploads(ctx, owner, ref)
}

func (r *RecordRepository) refreshDraftUploads(ctx context.Context, owner string, ref records.Ref) error {
	if r.draftExpiry == nil {
		return records.ErrUnavailable
	}
	scope := drafts.ForPrincipal(access.Principal{SubjectID: owner}).Scope()
	at, err := r.draftExpiry(ctx, scope, ref)
	if err != nil {
		return err
	}
	_, err = r.pool.Exec(ctx, `UPDATE `+recordUploads+` SET
 expires_at=CASE WHEN $3 THEN statement_timestamp() ELSE greatest($4::timestamptz,statement_timestamp()+interval '1 minute') END,
 draft_id=CASE WHEN $3 THEN NULL ELSE draft_id END
 WHERE owner_id=$1 AND draft_id=$2 AND expires_at<=statement_timestamp()`, owner, ref.ID, at.IsZero(), at)
	return err
}
