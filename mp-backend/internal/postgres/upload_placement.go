package postgres

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
)

type placementFiles interface {
	blobRemover
	CopyPlacement(context.Context, storage.File, string) error
}

type placementClaim struct {
	file         storage.File
	token, other string
	retiring     bool
	due          time.Time
}

// Reserve the other key BEFORE provider I/O. While moving, both addresses
// survive crashes, concurrent detachment and a lost acknowledgment. A
// subsequent step removes the obsolete copy only after the switch commits.
func (r *RecordRepository) PlaceAttachments(files placementFiles) jobs.Handler {
	return func(ctx context.Context, j jobs.Job) (jobs.Step, error) {
		if j.Group != bulk.Group || j.Kind != AttachmentPlacementKind || j.ScheduleID != placementSchedule || j.SubjectID != "" {
			return jobs.Step{}, jobs.ErrPermanent
		}
		work, cancel := context.WithTimeout(ctx, fileOperationTimeout)
		defer cancel()
		var claim placementClaim
		err := r.run(work, access.Principal{}, func(t *recordTx) error {
			if err := LockJobTx(work, t.Tx, j); err != nil {
				return err
			}
			return t.claimPlacement(&claim)
		})
		if err != nil {
			return jobs.Step{}, err
		}
		if claim.file.ID == "" {
			return jobs.Step{Done: true}, nil
		}
		if claim.other == "" {
			return jobs.Step{}, nil
		}
		if claim.retiring {
			old := claim.file
			old.BlobKey = claim.other
			// A crash can separate verification and retirement by days.
			// Restore any missing new copy before removing the fallback.
			if err = files.CopyPlacement(work, old, claim.file.BlobKey); err == nil {
				err = files.RemoveBlobs(work, old)
			}
		} else {
			err = files.CopyPlacement(work, claim.file, claim.other)
		}
		if err != nil {
			// Release the provider lease after a definite failure. The due time
			// leaves room for other files and for normal replica repairs.
			_, release := r.pool.Exec(ctx, `UPDATE `+recordUploads+` SET move_token=NULL,move_until=NULL,placement_due=clock_timestamp()+interval '5 minutes'
    WHERE id=$1 AND move_token=$2`, claim.file.ID, claim.token)
			return jobs.Step{}, errors.Join(err, release)
		}
		if err = jobs.BeginAtomicStep(ctx); err != nil {
			return jobs.Step{}, err
		}
		step := jobs.Step{Processed: 1}
		err = pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
			if err := reserveJobFinish(ctx, tx, j); err != nil {
				return err
			}
			if err := claim.complete(ctx, tx); err != nil {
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

func (t *recordTx) claimPlacement(c *placementClaim) error {
	var u storage.Upload
	var id string
	err := t.QueryRow(t.ctx, `SELECT id::text,object_key,bound_to::text,field_key,file_name,variant,meta,alternate_key,retiring,placement_due
 FROM `+recordUploads+` WHERE bound_to IS NOT NULL AND ready AND NOT deleting AND placement_due<=statement_timestamp()
 AND (move_until IS NULL OR move_until<=statement_timestamp())
 AND (repair_until IS NULL OR repair_until<=statement_timestamp())
 ORDER BY placement_due,id LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&id, &u.Object, &u.RecordID, &u.Field, &u.Name, &u.Variant, &u.File, &c.other, &c.retiring, &c.due)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	c.file = u.File
	if id != c.file.ID || c.file.Purpose != storage.Files || c.file.BlobKey == "" || !c.file.ValidBlobKey() {
		return storage.ErrInvalid
	}
	if !c.retiring {
		next, err := t.attachmentPath(u)
		if err != nil {
			return err
		}
		// Case and Unicode normalization can identify the same provider object.
		// Never delete an alias of the live file.
		if c.other != "" && !samePlacement(next, c.other) {
			// An interrupted copy targets an obsolete name. Recover the
			// live key if necessary and retire the abandoned destination.
			c.retiring = true
		} else if samePlacement(next, c.file.BlobKey) {
			_, err = t.Exec(t.ctx, `UPDATE `+recordUploads+` SET placement_due=NULL WHERE id=$1`, id)
			return err
		} else if c.other == "" {
			c.other = next
		}
	}
	sibling := c.file
	sibling.BlobKey = c.other
	if !sibling.ValidBlobKey() || samePlacement(c.other, c.file.BlobKey) {
		return storage.ErrInvalid
	}
	return t.QueryRow(t.ctx, `UPDATE `+recordUploads+` SET alternate_key=$2,move_token=pg_catalog.gen_random_uuid(),
 move_until=clock_timestamp()+$3::interval WHERE id=$1 RETURNING move_token::text`, id, c.other, fileOperationLease).Scan(&c.token)
}

func samePlacement(a, b string) bool {
	return strings.EqualFold(norm.NFC.String(a), norm.NFC.String(b))
}

func (t *recordTx) attachmentPath(u storage.Upload) (string, error) {
	obj, ok := t.defs.Objects[u.Object]
	if !ok {
		return "", storage.ErrNotFound
	}
	var title string
	if key := settingText(obj.Settings["titleField"]); key != "" {
		if err := t.QueryRow(t.ctx, "SELECT coalesce("+attr(key)+",'') FROM "+objectTable(u.Object)+" WHERE id=$1", u.RecordID).Scan(&title); err != nil {
			return "", err
		}
	}
	field := obj.Fields[u.Field]
	return storage.RecordBlobKey(u, settingText(obj.Settings["label"]), title, settingText(field.Settings["label"]), t.defs.FieldTypes[field.Type].Component == "image")
}

func (c placementClaim) complete(ctx context.Context, tx pgx.Tx) error {
	// A rename or merge reschedules the upload in the record transaction.
	// Keep the old address active until the new destination is confirmed.
	var unchanged bool
	err := tx.QueryRow(ctx, `SELECT bound_to IS NOT NULL AND placement_due IS NOT DISTINCT FROM $5 FROM `+recordUploads+`
 WHERE id=$1 AND move_token=$2 AND move_until>clock_timestamp() AND NOT deleting
 AND alternate_key=$3 AND meta->>'blobKey'=$4 FOR UPDATE`, c.file.ID, c.token, c.other, c.file.BlobKey, c.due).Scan(&unchanged)
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.ErrLeaseLost
	}
	if err != nil {
		return err
	}
	// A detached upload is collected at both reserved addresses by cleanup.
	// After retirement leave the file due for one last title/owner check,
	// since a rename or merge may have committed while I/O was in progress.
	active, other := c.file.BlobKey, c.other
	retire := false
	if c.retiring {
		other = ""
	} else if unchanged {
		if err := storagepg.SwitchPlacement(ctx, storageTx{storageDB{tx}, tx}, c.file, c.other); err != nil {
			return err
		}
		active, other = other, active
		c.file.PrimaryReady = true
		c.file.ReplicaReady = c.file.ReplicaID != ""
		retire = true
	}
	c.file.BlobKey = active
	_, err = tx.Exec(ctx, `UPDATE `+recordUploads+` SET meta=$2,
 alternate_key=$3,retiring=$4,move_token=NULL,move_until=NULL WHERE id=$1`, c.file.ID, c.file, other, retire)
	return err
}
