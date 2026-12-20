package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingOccurrence struct {
	Ticket outgoingTicket
	Due    time.Time
}

func (t *recordTx) scheduleOutgoing(ticket outgoingTicket, actor string, tr workflows.Trigger, after time.Time, resuming bool) error {
	due, err := tr.Next(after)
	if err != nil {
		return err
	}
	// Editing or resuming an expired single start must never repeat it.
	if resuming && tr.StartAt != "" && tr.IntervalSeconds == 0 && !due.After(after) {
		return nil
	}
	return t.queueOutgoingOccurrence(ticket, actor, due, "")
}

func (t *recordTx) queueOutgoingOccurrence(ticket outgoingTicket, actor string, due time.Time, key string) error {
	raw, err := json.Marshal(outgoingOccurrence{Ticket: ticket, Due: due})
	if err != nil {
		return err
	}
	_, err = EnqueueJobTx(t.ctx, t.Tx, jobs.Request{
		Group: integrations.OutboundGroup, Kind: integrations.OutgoingOccurrenceKind, SubjectID: actor,
		Payload: raw, NotBefore: due, DedupKey: key,
	})
	return err
}

// A clock tick is separate from delivery. Accept the occurrence and advance
// its schedule in one transaction, independently of network latency or retries.
func (r *RecordRepository) RunOutgoingOccurrence(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	var occurrence outgoingOccurrence
	if job.Group != integrations.OutboundGroup || job.Kind != integrations.OutgoingOccurrenceKind || job.ScheduleID != "" ||
		!records.ValidID(job.SubjectID) || json.Unmarshal(job.Payload, &occurrence) != nil || occurrence.Due.IsZero() {
		return jobs.Step{}, jobs.ErrPermanent
	}
	ticket := occurrence.Ticket
	if !records.ValidID(ticket.RuleID) || ticket.Revision <= 0 || (ticket.Source != "schedule" && ticket.Source != "date") || !ticket.validSource() {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	err := r.runMutation(ctx, access.Principal{SubjectID: job.SubjectID}, "", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, job); err != nil {
			return err
		}
		var tr workflows.Trigger
		err := t.QueryRow(ctx, "SELECT trigger FROM "+outgoingRules+" WHERE id=$1 AND actor=$2 AND $3 BETWEEN trigger_since AND revision AND active FOR SHARE",
			ticket.RuleID, job.SubjectID, ticket.Revision).Scan(&tr)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		step := jobs.Step{Done: true}
		if ticket.Source == "schedule" && tr.Scheduled() || ticket.Source == "date" && tr.DateField != "" {
			if err := t.queueOutgoing(ticket, job.ID, &occurrence.Due); err != nil {
				return err
			}
			step.Processed = 1
			if tr.Cron != "" || tr.IntervalSeconds != 0 {
				if err := t.scheduleOutgoing(ticket, job.SubjectID, tr, occurrence.Due, false); err != nil {
					return err
				}
			}
		}
		return finishReservedJobTx(ctx, t.Tx, job, step)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	return jobs.Step{Done: true, Committed: true}, nil
}

// The current job is the appointment. Cancel it under its indexed key in
// the record transaction, fencing even a worker that just claimed the job.
func (t *recordTx) rescheduleOutgoingDate(d outgoingTrigger, e *pendingChange) error {
	key := "date:" + d.id + ":" + e.ID
	_, err := t.Exec(t.ctx, `UPDATE mpcrm_jobs.jobs SET state='canceled',token=NULL,lease_until=NULL,queue_id=NULL
 WHERE group_id=$1 AND kind=$2 AND subject_id=$3 AND dedup_key=$4 AND state IN ('queued','running')`,
		integrations.OutboundGroup, integrations.OutgoingOccurrenceKind, d.actor, key)
	if err != nil {
		return err
	}
	due, err := t.triggerDate(e, d.trigger)
	if err != nil || due.IsZero() {
		return err
	}
	ticket := outgoingTicket{RuleID: d.id, Revision: d.revision, Source: "date", RecordID: e.ID, Version: e.dateRow.Version}
	return t.queueOutgoingOccurrence(ticket, d.actor, due, key)
}
