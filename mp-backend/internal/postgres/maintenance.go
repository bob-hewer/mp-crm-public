package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
)

const (
	replayCleanupSchedule      = "be446fc0-e070-421d-aa04-c53375162a1e"
	ReplayCleanupKind          = "replay_cleanup"
	reservationCleanupSchedule = "82493d67-ca5b-4bdb-b9d4-b570399d854d"
	ReservationCleanupKind     = "reservation_cleanup"
)

// The same immutable settings identify the protected schedules at migration
// and startup. Administrators may define additional schedules independently.
var systemSchedules = map[string]struct{ kind, cron string }{
	retentionScheduleID:        {TrashRetentionKind, retentionCron},
	replayCleanupSchedule:      {ReplayCleanupKind, "25 * * * *"},
	reservationCleanupSchedule: {ReservationCleanupKind, "*/15 * * * *"},
	uploadCleanupSchedule:      {UploadCleanupKind, "*/15 * * * *"},
	placementSchedule:          {AttachmentPlacementKind, "* * * * *"},
}

func (r *JobRepository) ensureMaintenance(ctx context.Context, id string) error {
	schedule, ok := systemSchedules[id]
	if !ok {
		return errors.New("unknown system maintenance schedule")
	}
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		var now time.Time
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
			return err
		}
		next, err := jobs.Next(schedule.cron, "UTC", now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO mpcrm_jobs.schedules(id,group_id,kind,subject_id,cron,timezone,enabled,payload,next_run)
 VALUES($1,$2,$3,'',$4,'UTC',true,'{}',$5) ON CONFLICT(id) DO NOTHING`, id, bulk.Group, schedule.kind, schedule.cron, next)
		if err != nil {
			return err
		}
		return checkSystemSchedules(ctx, tx, id)
	})
}

func checkSystemSchedules(ctx context.Context, tx pgx.Tx, ids ...string) error {
	if len(ids) == 0 {
		for id := range systemSchedules {
			ids = append(ids, id)
		}
	}
	rows, err := tx.Query(ctx, `SELECT id::text,kind,cron,
 group_id=$2 AND subject_id='' AND timezone='UTC' AND enabled AND next_run IS NOT NULL
 FROM mpcrm_jobs.schedules WHERE id=ANY($1::text[]::uuid[])`, ids, bulk.Group)
	if err != nil {
		return err
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var id, kind, cron string
		var valid bool
		if err := rows.Scan(&id, &kind, &cron, &valid); err != nil {
			return err
		}
		expected, ok := systemSchedules[id]
		if !valid || !ok || kind != expected.kind || cron != expected.cron {
			return errors.New("invalid system maintenance schedule")
		}
		count++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if count != len(ids) {
		return ErrServiceMigrationRequired
	}
	return nil
}

func (r *JobRepository) EnsureRecordMaintenance(ctx context.Context) error {
	if err := r.ensureMaintenance(ctx, replayCleanupSchedule); err != nil {
		return err
	}
	return r.ensureMaintenance(ctx, reservationCleanupSchedule)
}

// Do not accept client-supplied schedules or a cutoff. Absence of a live
// form is checked separately by the allocator before releasing a number.
func (r *RecordRepository) RunReservationCleanup(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	if job.Group != bulk.Group || job.Kind != ReservationCleanupKind || job.SubjectID != "" || job.ScheduleID != reservationCleanupSchedule {
		return jobs.Step{}, jobs.ErrPermanent
	}
	const page = 250
	n, err := r.PruneExpiredReservations(ctx, page)
	if err != nil {
		return jobs.Step{}, err
	}
	// Dynamic paths may create one reservation per record. Reclaim expired
	// slots only, without competing with a delivery extending its deadline.
	tag, err := r.pool.Exec(ctx, `WITH expired AS (
 SELECT endpoint_digest FROM `+httpQuotas+` WHERE next_at<=statement_timestamp()
 ORDER BY next_at LIMIT $1 FOR UPDATE SKIP LOCKED)
 DELETE FROM `+httpQuotas+` AS q USING expired e WHERE q.endpoint_digest=e.endpoint_digest`, page)
	slots := tag.RowsAffected()
	return jobs.Step{Processed: n + slots, Done: n < page && slots < page}, err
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
