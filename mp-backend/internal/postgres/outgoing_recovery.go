package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

type outgoingCheckpoint struct {
	BatchDigest  string                         `json:"batchDigest,omitempty"`
	Attempts     []integrations.DeliveryAttempt `json:"attempts,omitempty"`
	Count        int                            `json:"count,omitempty"`
	State        string                         `json:"state"`
	Status       int                            `json:"status,omitempty"`
	DrainThrough time.Time                      `json:"drainThrough,omitzero"`
	FailedSince  time.Time                      `json:"failedSince,omitzero"`
}

// The marks are measured from the first failure. Never send a burst to
// catch up on missed marks after a worker was offline.
func (c *outgoingCheckpoint) nextProbe(now time.Time) time.Time {
	if c.FailedSince.IsZero() {
		c.FailedSince = now
	}
	for _, seconds := range [...]int{10, 30, 60, 120, 300, 600, 1200, 2400, 3600} {
		at := c.FailedSince.Add(time.Duration(seconds) * time.Second)
		if at.After(now) {
			return at
		}
	}
	return time.Time{}
}

func (pub outgoingPublication) accepts(ticket outgoingTicket) bool {
	since := pub.primary
	if ticket.Destination == "additional" {
		if pub.additional == nil {
			return false
		}
		since = *pub.additional
	}
	return since > 0 && ticket.Revision >= since
}

// A quota wait suspends the outage clock. It never advances the probe
// schedule or consumes time toward disabling the recipient.
func (c *outgoingCheckpoint) pause(now, until time.Time) {
	c.State = "waiting"
	if !c.FailedSince.IsZero() && until.After(now) {
		c.FailedSince = c.FailedSince.Add(until.Sub(now))
	}
}

// A concurrent edit may have replaced or disabled this destination while
// the request was in flight. Only the current publication can be suspended.
func (r *RecordRepository) finishOutgoing(ctx context.Context, job jobs.Job, ticket outgoingTicket, previous outgoingCheckpoint, digest []byte, response *workflows.HTTPResponse) (jobs.Step, error) {
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	var step jobs.Step
	err := r.runMutation(ctx, access.Principal{SubjectID: job.SubjectID}, "", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, job); err != nil {
			return err
		}
		now, err := r.httpClock(t)
		if err != nil {
			return err
		}
		c := previous
		step = jobs.Step{}
		rule, pub, err := r.loadOutgoing(t, ticket.RuleID, true)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if response != nil && response.Status == http.StatusTooManyRequests {
			step.NotBefore, err = r.pauseHTTP(t, digest, *response)
			if err != nil {
				return err
			}
		}
		switch {
		case !rule.Active || !pub.accepts(ticket):
			step = jobs.Step{Done: true}
			c.State = "skipped"
		case response == nil:
			// No HTTP slot was consumed. A changed or inaccessible batch
			// ends here, but the next eligible batch inherits the outage.
			step.Done = true
			if err := t.releaseOutgoing(ticket, c.FailedSince, c.DrainThrough, time.Time{}); err != nil {
				return err
			}
		case c.State == "delivered":
			step.Done, step.Processed = true, 1
			// A new outage during a drain can accumulate more work. Only a
			// successful probe advances the boundary to its recovery time.
			if !c.FailedSince.IsZero() {
				c.DrainThrough = now
			}
			if err := t.releaseOutgoing(ticket, time.Time{}, c.DrainThrough, now.Add(time.Second)); err != nil {
				return err
			}
		case response.Status == http.StatusTooManyRequests:
			c.pause(now, step.NotBefore)
		default:
			step.NotBefore = c.nextProbe(now)
			if !step.NotBefore.IsZero() {
				c.State = "retrying"
				if response.RetryAfter != "" {
					if after := response.RetryAt(now); after.After(step.NotBefore) {
						step.NotBefore = after
					}
				}
				break
			}
			c.State, step.Done = "failed", true
			if err := r.disableOutgoing(t, rule, pub, ticket.Destination); err != nil {
				return err
			}
		}
		step.Checkpoint, err = json.Marshal(c)
		if err != nil {
			return err
		}
		return finishReservedJobTx(ctx, t.Tx, job, step)
	})
	step.Committed = err == nil
	return step, err
}

// Hand the head position to one queued delivery per second until the
// backlog present at recovery is exhausted. The normal URL quota can
// extend that interval. Other recipients retain their own cadence.
func (t *recordTx) releaseOutgoing(ticket outgoingTicket, failedSince, through, due time.Time) error {
	// Never reuse the previous batch digest, attempts or retry count.
	next, err := json.Marshal(outgoingCheckpoint{State: "queued", FailedSince: failedSince, DrainThrough: through})
	if err != nil {
		return err
	}
	destination := ticket.Destination
	if destination == "" {
		destination = "primary"
	}
	if !failedSince.IsZero() {
		through = time.Time{} // A new outage supersedes the old drain boundary.
	}
	_, err = t.Exec(t.ctx, `UPDATE mpcrm_jobs.jobs SET due=greatest(due,$1), checkpoint=$2 WHERE id=(
 SELECT id FROM mpcrm_jobs.jobs WHERE group_id=$3 AND kind=$4 AND serial_key=$5 AND state='queued'
   AND ($6::timestamptz IS NULL OR created_at<=$6) ORDER BY created_at,id LIMIT 1 FOR UPDATE)`,
		requestedStart(due), next, integrations.OutboundGroup, integrations.OutgoingKind, ticket.RuleID+":"+destination, requestedStart(through))
	return err
}

func (r *RecordRepository) disableOutgoing(t *recordTx, rule integrations.OutgoingRule, pub outgoingPublication, destination string) error {
	input := rule.RuleSettings
	if destination == "additional" {
		a := *input.Additional
		a.Active = false
		input.Additional = &a
	} else {
		input.PrimaryDisabled = true
	}
	input.Active = !input.PrimaryDisabled || (input.Additional != nil && input.Additional.Active)
	next := pub.next(pub.actor, rule, input)
	rule.RuleSettings = input
	rule.Revision++
	if err := r.storeOutgoing(t, rule, pub, next, rule.Trigger.StartAt); err != nil || rule.Active {
		return err
	}
	return t.webhookDisabled(rule.ID)
}

func checkWebhookAlerts(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='webhook_id' AND NOT attisdropped)`, recordInbox).Scan(&installed); err != nil || installed {
		return err
	}
	if !migrate {
		return migrationNeeded("webhook notifications")
	}
	_, err := tx.Exec(ctx, `ALTER TABLE `+recordInbox+`
 ALTER COLUMN record_id DROP NOT NULL,
 ADD COLUMN webhook_id uuid REFERENCES `+outgoingRules+` ON DELETE CASCADE,
 DROP CONSTRAINT inbox_category_check,DROP CONSTRAINT inbox_check,
 ADD CONSTRAINT inbox_category_check CHECK(category IN ('mention','reply','favorite','task_assignment','task_reminder','task_digest','webhook_disabled')),
 ADD CONSTRAINT inbox_check CHECK(
    (category='webhook_disabled' AND webhook_id IS NOT NULL AND record_id IS NULL AND comment_id IS NULL)
 OR (category<>'webhook_disabled' AND webhook_id IS NULL AND record_id IS NOT NULL
     AND (category NOT IN ('mention','reply') OR comment_id IS NOT NULL)));
 CREATE INDEX ON `+recordInbox+`(webhook_id) WHERE webhook_id IS NOT NULL`)
	return err
}

// The rule, all bell entries and the last probe commit together. Only
// emit the diagnostic after commit so a transaction retry cannot repeat it.
func (t *recordTx) webhookDisabled(id string) error {
	rows, err := t.Query(t.ctx, `INSERT INTO `+recordInbox+`(recipient_id,webhook_id,category)
 SELECT u.id,$1,$2 FROM `+activeHuman+` JOIN `+administrators+` a ON a.user_id=u.id WHERE u.id<>$3 ORDER BY u.id
 RETURNING recipient_id::text`, id, records.WebhookDisabled, iam.SystemUserID)
	if err != nil {
		return err
	}
	recipients, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, recipient := range recipients {
		if err := t.advancePersonal(recipient); err != nil {
			return err
		}
	}
	t.afterCommit = append(t.afterCommit, func() { log.Printf("ERROR outgoing webhook disabled after last recipient failed (rule=%s)", id) })
	return nil
}
