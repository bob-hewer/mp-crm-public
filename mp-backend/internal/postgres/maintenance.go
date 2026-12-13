package postgres

import (
	"context"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
)

const (
	replayCleanupSchedule      = "be446fc0-e070-421d-aa04-c53375162a1e"
	ReplayCleanupKind          = "replay_cleanup"
	reservationCleanupSchedule = "82493d67-ca5b-4bdb-b9d4-b570399d854d"
	ReservationCleanupKind     = "reservation_cleanup"
)

func (r *JobRepository) EnsureRecordMaintenance(ctx context.Context) error {
	if err := r.ensureMaintenance(ctx, replayCleanupSchedule, ReplayCleanupKind, "25 * * * *"); err != nil {
		return err
	}
	return r.ensureMaintenance(ctx, reservationCleanupSchedule, ReservationCleanupKind, "*/15 * * * *")
}

// Do not accept client-supplied schedules or a cutoff. Absence of a live
// form is checked separately by the allocator before releasing a number.
func (r *RecordRepository) RunReservationCleanup(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	if job.Group != bulk.Group || job.Kind != ReservationCleanupKind || job.SubjectID != "" || job.ScheduleID != reservationCleanupSchedule {
		return jobs.Step{}, jobs.ErrPermanent
	}
	const page = 250
	n, err := r.PruneExpiredReservations(ctx, page)
	return jobs.Step{Processed: n, Done: n < page}, err
}

// A newer ACL revision permanently invalidates the response. Retain the
// fingerprint and status so old keys never repeat a committed mutation.
func (r *RecordRepository) RunReplayCleanup(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	if job.Group != bulk.Group || job.Kind != ReplayCleanupKind || job.SubjectID != "" || job.ScheduleID != replayCleanupSchedule {
		return jobs.Step{}, jobs.ErrPermanent
	}
	const page = 250
	tag, err := r.pool.Exec(ctx, `WITH stale AS (
 SELECT actor,replay_key FROM `+recordReplays+`
 WHERE body IS NOT NULL AND acl_revision < (SELECT acl_revision FROM `+accountRegistration+` WHERE singleton)
 ORDER BY acl_revision,actor,replay_key LIMIT $1 FOR UPDATE SKIP LOCKED)
 UPDATE `+recordReplays+` r SET body=NULL FROM stale s WHERE r.actor=s.actor AND r.replay_key=s.replay_key`, page)
	n := tag.RowsAffected()
	return jobs.Step{Processed: n, Done: n < page}, err
}
