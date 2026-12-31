package postgres

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records/identity"
)

// Select groups by their least recent dispatch. The short group lock reserves
// the shared choice of lane. The worker releases every SQL lock before I/O.
// A schedule's due time is its logical occurrence. Another scheduler may
// already have released its group before this run was materialized.
const releasedJob = `(g.cron='' OR j.admitted OR ((j.schedule_id IS NOT NULL OR j.created_at<=g.cutoff) AND j.due<=g.cutoff))`

const claimGroupSQL = `SELECT g.id FROM mpcrm_jobs.groups g WHERE g.enabled AND NOT(g.id=ANY($2::text[]))
 AND EXISTS(SELECT FROM mpcrm_jobs.jobs j WHERE j.group_id=g.id AND j.kind=ANY($1::text[]) AND
 ((j.state='queued' AND j.due<=statement_timestamp() AND ` + releasedJob + `) OR (j.state='running' AND j.lease_until<=statement_timestamp())))
 AND EXISTS(SELECT FROM mpcrm_jobs.queues q WHERE q.group_id=g.id AND NOT EXISTS(SELECT FROM mpcrm_jobs.jobs j WHERE j.queue_id=q.id AND j.state='running' AND j.lease_until>statement_timestamp()))
 ORDER BY g.last_claim NULLS FIRST,g.id LIMIT 1 FOR NO KEY UPDATE OF g SKIP LOCKED`

func (r *JobRepository) Claim(ctx context.Context, kinds []string, lease time.Duration) (jobs.Job, error) {
	var j jobs.Job
	if lease <= 0 {
		return j, jobs.ErrInvalid
	}
	if len(kinds) == 0 {
		return j, jobs.ErrEmpty
	}
	err := pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		visited := []string{}
		for {
			var group string
			if err := tx.QueryRow(ctx, claimGroupSQL, kinds, visited).Scan(&group); err != nil {
				return err
			}
			visited = append(visited, group)
			// Expired attempts still holding an in-flight effects transaction are skipped;
			// a committed effects transaction is visible before a replacement can claim.
			if _, err := tx.Exec(ctx, `UPDATE mpcrm_jobs.jobs j SET state='queued',queue_id=NULL,token=NULL,lease_until=NULL,last_error=$2,last_failure_at=clock_timestamp() FROM (
  SELECT id FROM mpcrm_jobs.jobs WHERE group_id=$1 AND state='running' AND lease_until<=statement_timestamp() FOR UPDATE SKIP LOCKED) x WHERE j.id=x.id`, group, jobs.FailureLeaseExpired); err != nil {
				return err
			}
			var lane string
			if err := tx.QueryRow(ctx, `SELECT q.id::text FROM mpcrm_jobs.queues q WHERE q.group_id=$1 AND NOT EXISTS(SELECT FROM mpcrm_jobs.jobs j WHERE j.queue_id=q.id AND j.state='running')
   ORDER BY q.created_at,q.id LIMIT 1`, group).Scan(&lane); errors.Is(err, pgx.ErrNoRows) {
				continue
			} else if err != nil {
				return err
			}
			// The group lock serializes claims. A busy recipient cannot fill
			// all lanes while other recipients have dispatchable work.
			// A yielded continuation retains its position at the head of
			// its serial queue, even while no worker is holding a lease.
			const claim = `WITH candidate AS (SELECT j.id FROM mpcrm_jobs.jobs j JOIN mpcrm_jobs.groups g ON g.id=j.group_id
   WHERE j.group_id=$1 AND j.kind=ANY($2::text[]) AND j.state='queued' AND j.due<=statement_timestamp() AND ` + releasedJob + `
   AND (j.serial_key IS NULL OR NOT EXISTS (SELECT FROM mpcrm_jobs.jobs busy
     WHERE busy.group_id=j.group_id AND busy.serial_key=j.serial_key AND busy.state='running'))
   AND (j.serial_key IS NULL OR j.checkpoint IS NOT NULL OR NOT EXISTS (SELECT FROM mpcrm_jobs.jobs head
     WHERE head.group_id=j.group_id AND head.serial_key=j.serial_key AND head.state='queued' AND head.checkpoint IS NOT NULL))
   ORDER BY j.due,j.created_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
   UPDATE mpcrm_jobs.jobs SET state='running',queue_id=$3,admitted=true,attempts=attempts+1,token=$4,lease_until=clock_timestamp()+$5::interval
   WHERE id=(SELECT id FROM candidate) RETURNING ` + jobBaseFields + `,payload,checkpoint,token`
			if err := tx.QueryRow(ctx, claim, group, kinds, lane, rand.Text(), lease).Scan(append(jobFields(&j), &j.Payload, &j.Checkpoint, &j.Token)...); errors.Is(err, pgx.ErrNoRows) {
				continue
			} else if err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE mpcrm_jobs.groups SET last_claim=clock_timestamp() WHERE id=$1`, group)
			return err
		}
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.Job{}, jobs.ErrEmpty
	}
	if err != nil {
		return jobs.Job{}, err
	}
	return j, nil
}

// LockJobTx fences a domain effect by the live lease. Recovery and terminal
// transitions take FOR UPDATE and wait until this transaction ends. The
// KEY SHARE lock is compatible with updating just the lease deadline.
func LockJobTx(ctx context.Context, tx pgx.Tx, j jobs.Job) error {
	if !identity.Valid(j.ID) || j.Token == "" {
		return jobs.ErrLeaseLost
	}
	var ok bool
	err := tx.QueryRow(ctx, `SELECT true FROM mpcrm_jobs.jobs WHERE id=$1 AND state='running' AND token=$2 AND lease_until>clock_timestamp() FOR KEY SHARE`, j.ID, j.Token).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.ErrLeaseLost
	}
	return err
}
func (r *JobRepository) Renew(ctx context.Context, j jobs.Job, lease time.Duration) error {
	if lease <= 0 {
		return jobs.ErrInvalid
	}
	if !identity.Valid(j.ID) || j.Token == "" {
		return jobs.ErrLeaseLost
	}
	tag, err := r.db.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()+$3::interval WHERE id=$1 AND state='running' AND token=$2 AND lease_until>clock_timestamp()`, j.ID, j.Token, lease)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return jobs.ErrLeaseLost
	}
	return nil
}

// Ownership changes must conflict with the KEY SHARE lock held by effects.
// A heartbeat updates only lease_until and does not change ownership.
const ownsJob = `WITH owned AS (SELECT id FROM mpcrm_jobs.jobs WHERE id=$1 AND state='running' AND token=$2 AND lease_until>clock_timestamp() FOR UPDATE) `

func (r *JobRepository) Finish(ctx context.Context, j jobs.Job, step jobs.Step) error {
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error { return FinishJobTx(ctx, tx, j, step) })
}

// FinishJobTx commits progress within the caller's transaction, including
// domain writes that must become visible at exactly the same checkpoint.
func FinishJobTx(ctx context.Context, tx pgx.Tx, j jobs.Job, step jobs.Step) error {
	if err := reserveJobFinish(ctx, tx, j); err != nil {
		return err
	}
	return finishReservedJobTx(ctx, tx, j, step)
}

// Reserve a live lease exclusively before processing a database-only step.
// The claimant must keep this lock through the effects and checkpoint commit.
func reserveJobFinish(ctx context.Context, tx pgx.Tx, j jobs.Job) error {
	if !identity.Valid(j.ID) || j.Token == "" {
		return jobs.ErrLeaseLost
	}
	var held bool
	err := tx.QueryRow(ctx, ownsJob+`SELECT true FROM owned`, j.ID, j.Token).Scan(&held)
	if errors.Is(err, pgx.ErrNoRows) {
		return jobs.ErrLeaseLost
	}
	return err
}

func finishReservedJobTx(ctx context.Context, tx pgx.Tx, j jobs.Job, step jobs.Step) error {
	if (step.Done && !step.NotBefore.IsZero()) || step.Processed < 0 || !validJobJSON(step.Checkpoint) || !validJobJSON(step.Result) {
		return jobs.ErrInvalid
	}
	// A checkpoint yields the lane. Its due time moves to the back of the ready
	// work, and the next step starts with its own attempt budget.
	tag, err := tx.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET state=CASE WHEN $3 THEN 'succeeded' ELSE 'queued' END,processed=processed+$4,checkpoint=coalesce($5::json,checkpoint),
   due=greatest(clock_timestamp(),$6::timestamptz),lease_until=NULL,token=NULL,queue_id=CASE WHEN $3 THEN queue_id END,attempts=CASE WHEN $3 THEN attempts ELSE 0 END
   WHERE id=$1 AND token=$2 AND state='running'`, j.ID, j.Token, step.Done, step.Processed, step.Checkpoint, requestedStart(step.NotBefore))
	if err != nil {
		return jobError(err)
	}
	if tag.RowsAffected() != 1 {
		return jobs.ErrLeaseLost
	}
	if len(step.Result) > 0 {
		_, err = tx.Exec(ctx, `INSERT INTO mpcrm_jobs.results(job_id,page,data) SELECT $1,coalesce(max(page),0)+1,$2 FROM mpcrm_jobs.results WHERE job_id=$1`, j.ID, step.Result)
	}
	if err != nil {
		return jobError(err)
	}
	if step.Done {
		if j.Kind == publication.SchemaPlanKind {
			return discardSchemaPlan(ctx, tx, j.ID, false)
		}
		if j.Kind == BatchJobKind {
			return discardBatch(ctx, tx, j.ID)
		}
		if j.Kind == bulk.ExportKind {
			return discardSheetSelection(ctx, tx, j.ID)
		}
		return discardTerminalImport(ctx, tx, j.ID)
	}
	return nil
}

// Completed imports keep their progress and diagnostics. The inline input and
// streamed pages are needed only while active. Keep the digest of keyed
// browser input so future retries can be compared after discarding the rows.
func discardTerminalImport(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, `WITH finished AS (
 UPDATE mpcrm_jobs.jobs SET payload='{}'::json,payload_digest=CASE WHEN retain_key THEN payload_digest END WHERE id=$1 AND group_id=$2 AND kind=$3 AND state IN ('succeeded','failed','canceled') RETURNING id)
 DELETE FROM mpcrm_jobs.import_pages p USING finished f WHERE p.job_id=f.id`, id, bulk.Group, bulk.ImportKind)
	return err
}

func (r *JobRepository) Fail(ctx context.Context, j jobs.Job, delay time.Duration, terminal bool, failure jobs.Failure) error {
	if !jobs.ValidFailureCode(failure.Code) {
		return jobs.ErrInvalid
	}
	if delay < 0 {
		return jobs.ErrInvalid
	}
	if !identity.Valid(j.ID) || j.Token == "" {
		return jobs.ErrLeaseLost
	}
	var detail json.RawMessage
	if row := failure.Row; row != nil {
		if !terminal || j.Group != bulk.Group || j.Kind != bulk.ImportKind || row.Row < 1 {
			return jobs.ErrInvalid
		}
		// The input type is lost when the terminal transaction discards the
		// payload. Preserve the worksheet position without changing data offsets.
		report := *row
		if revision, _ := bulk.SheetPolicy(j.Payload); revision != "" {
			report.SourceRow = report.Row + 1
		}
		raw, err := json.Marshal(report)
		if err != nil || len(raw) > maxRowFailureJSON {
			// Even oversized validation details must not prevent acknowledging
			// a failed job or discard its source position.
			report.Additional += len(report.Issues)
			report.Issues = nil
			raw, _ = json.Marshal(report)
		}
		detail = raw
	}
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, ownsJob+`UPDATE mpcrm_jobs.jobs SET state=CASE WHEN $3 THEN 'failed' ELSE 'queued' END,
  last_error=$5,row_failure=$6,last_failure_at=clock_timestamp(),due=clock_timestamp()+$4::interval,lease_until=NULL,token=NULL,queue_id=CASE WHEN $3 THEN queue_id END
  WHERE id=(SELECT id FROM owned) AND token=$2 AND lease_until>clock_timestamp()`, j.ID, j.Token, terminal, delay, failure.Code, detail)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return jobs.ErrLeaseLost
		}
		if terminal {
			if j.Kind == publication.SchemaPlanKind {
				return discardSchemaPlan(ctx, tx, j.ID, true)
			}
			if j.Kind == BatchJobKind {
				return discardBatch(ctx, tx, j.ID)
			}
			if j.Kind == bulk.ExportKind {
				return discardSheetSelection(ctx, tx, j.ID)
			}
			return discardTerminalImport(ctx, tx, j.ID)
		}
		return nil
	})
}

// The run list and the locking command must agree on which work belongs to
// this browser session. An integration key has a distinct execution identity.
const browserCancelTarget = `subject_id=$1 AND subject_id<>'' AND group_id=$2
 AND (kind IN ($3,$4,$5) OR (kind=$6 AND payload->>'keyId'=''))`

func browserCancelArgs(owner string) []any {
	return []any{owner, bulk.Group, bulk.ImportKind, bulk.ExportKind, publication.SchemaPlanKind, BatchJobKind}
}

// CancelOwnedJob uses the same row lock as a page commit. A running database
// step either commits its effects and count first, or loses the lease before
// it can write. No system work, other subject or credential is selectable.
func (r *JobRepository) CancelOwnedJob(ctx context.Context, id, owner string) (jobs.Job, error) {
	if !identity.Valid(id) || owner == "" {
		return jobs.Job{}, jobs.ErrNotFound
	}
	var j jobs.Job
	err := pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		var err error
		err = tx.QueryRow(ctx, `SELECT `+jobBaseFields+`,checkpoint FROM mpcrm_jobs.jobs WHERE id=$7 AND `+browserCancelTarget+` FOR UPDATE`,
			append(browserCancelArgs(owner), id)...).Scan(append(jobFields(&j), &j.Checkpoint)...)
		if err != nil {
			return jobError(err)
		}
		switch j.State {
		case "canceled":
			return nil
		case "queued", "running":
		default:
			return jobs.ErrConflict
		}
		if j.Kind == bulk.ImportKind && bulk.NeedsRolePublication(j.Checkpoint) {
			// Hand off the committed page before clearing its checkpoint. Use
			// one job per import so a concurrently finishing publication cannot
			// acknowledge a later cancellation it never observed.
			if _, err := EnqueueJobTx(ctx, tx, jobs.Request{Group: bulk.Group, Kind: bulk.PublishRolesKind, DedupKey: j.ID}); err != nil {
				return err
			}
		}
		j, err = readJob(tx.QueryRow(ctx, `UPDATE mpcrm_jobs.jobs SET state='canceled',token=NULL,lease_until=NULL,queue_id=NULL,checkpoint=NULL WHERE id=$1 RETURNING `+jobBaseFields, id))
		if err != nil {
			return err
		}
		switch j.Kind {
		case publication.SchemaPlanKind:
			return discardSchemaPlan(ctx, tx, id, true)
		case BatchJobKind:
			return discardBatch(ctx, tx, id)
		case bulk.ImportKind:
			return discardTerminalImport(ctx, tx, id)
		case bulk.ExportKind:
			if err = discardSheetSelection(ctx, tx, id); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `DELETE FROM mpcrm_jobs.results WHERE job_id=$1`, id)
			return err
		}
		return jobs.ErrInvalid
	})
	return j, err
}
