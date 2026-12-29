package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingTicket struct {
	Started     time.Time `json:"started,omitzero"`
	Batch       []string  `json:"batch,omitempty"`
	LaunchID    string    `json:"launchId,omitempty"`
	Destination string    `json:"destination"`
	RuleID      string    `json:"ruleId"`
	Revision    int64     `json:"revision"`
	EventID     int64     `json:"eventId,omitempty"`
	Source      string    `json:"source,omitempty"`
	RecordID    string    `json:"recordId,omitempty"`
	Version     int64     `json:"version,omitempty"`
}

// Each enabled recipient accepts tickets from its own continuous run
// of revisions. Zero disables the recipient and nil means it is absent.
type outgoingPublication struct {
	actor      string
	trigger    int64
	primary    int64
	additional *int64
}

func (r *RecordRepository) loadOutgoing(t *recordTx, id string, edit bool) (integrations.OutgoingRule, outgoingPublication, error) {
	var rule integrations.OutgoingRule
	var pub outgoingPublication
	var sealed []byte
	var trigger storedOutgoingTrigger
	rule.ID = id
	lock := " FOR SHARE"
	if edit {
		lock = " FOR UPDATE"
	}
	err := t.QueryRow(t.ctx, "SELECT working_version,published_version,revision,actor::text,label,active,object_key,scope,trigger,sealed,primary_since,additional_since,trigger_since FROM "+outgoingRules+" WHERE id=$1"+lock, id).Scan(
		&rule.WorkingVersion, &rule.PublishedVersion, &rule.Revision, &pub.actor, &rule.Label, &rule.Active, &rule.Object, &rule.Scope, &trigger, &sealed, &pub.primary, &pub.additional, &pub.trigger)
	if err != nil {
		return rule, pub, err
	}
	rule.Trigger, rule.ActionKey = trigger.Trigger, trigger.ActionKey
	err = r.outgoing.OpenRule(&rule, pub.actor, sealed)
	return rule, pub, err
}

func (r *RecordRepository) outgoingPayload(t *recordTx, job jobs.Job, ticket outgoingTicket) (workflows.HTTPPayload, error) {
	var empty workflows.HTTPPayload
	if err := t.outgoingAccess("update"); err != nil {
		return empty, err
	}
	rule, pub, err := r.loadOutgoing(t, ticket.RuleID, false)
	if err != nil {
		return empty, err
	}
	actor := pub.actor
	if !rule.Active || rule.Revision < ticket.Revision || actor != job.SubjectID || !pub.accepts(ticket) {
		return empty, records.ErrForbidden
	}
	// Render and authorize only this recipient. Changes to the other
	// recipient's allowlist must not interrupt a valid delivery.
	switch ticket.Destination {
	case "", "primary":
		if rule.PrimaryDisabled {
			return empty, records.ErrForbidden
		}
	case "additional":
		if rule.Additional == nil || !rule.Additional.Active {
			return empty, records.ErrForbidden
		}
		rule.HTTP.Origin, rule.HTTP.URL = rule.Additional.Origin, rule.Additional.URL
	default:
		return empty, records.ErrInvalid
	}
	rule.Additional = nil
	if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
		return empty, err
	}
	payload, err := t.renderOutgoing(rule, actor, ticket, job.CreatedAt, nil)
	if err != nil {
		return empty, err
	}
	return payload, LockJobTx(t.ctx, t.Tx, job)
}

// No transaction or record lock crosses the network boundary. A lost lease
// cannot commit history and a recovered worker uses the same delivery ID.
func (r *RecordRepository) RunOutgoing(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	var ticket outgoingTicket
	if job.Group != integrations.OutboundGroup || job.Kind != integrations.OutgoingKind || job.ScheduleID != "" ||
		!records.ValidID(job.ID) || !records.ValidID(job.SubjectID) || json.Unmarshal(job.Payload, &ticket) != nil ||
		!records.ValidID(ticket.RuleID) || ticket.Revision <= 0 || !ticket.validSource() {
		return jobs.Step{}, jobs.ErrPermanent
	}
	var previous outgoingCheckpoint
	if len(job.Checkpoint) > 0 && json.Unmarshal(job.Checkpoint, &previous) != nil {
		return jobs.Step{}, jobs.ErrPermanent
	}
	var payload workflows.HTTPPayload
	var sent outgoingCheckpoint
	var step jobs.Step
	err := r.runMutation(ctx, access.Principal{SubjectID: job.SubjectID}, "", func(t *recordTx) error {
		var err error
		step = jobs.Step{}
		payload, err = r.outgoingPayload(t, job, ticket)
		if err != nil {
			return err
		}
		if previous.BatchDigest != "" && previous.BatchDigest != payload.BatchDigest {
			return errHTTPBatchChanged
		}
		until, err := r.reserveHTTP(t, httpAddress(payload), payload.Interval)
		if err != nil {
			return err
		}
		now, err := r.httpClock(t)
		if err != nil {
			return err
		}
		if until.IsZero() {
			// Record admission under the live lease before I/O. Even after
			// an unknown outcome the next sender increments this counter.
			counter := previous.Count
			payload.RetryCount = &counter
			sent = previous
			sent.BatchDigest = payload.BatchDigest
			sent.Attempts = append(sent.Attempts, integrations.DeliveryAttempt{At: now, RetryCount: counter})
			// An indefinitely throttled receiver must not grow the job
			// without bound. Retain the latest 50 starts and total count.
			if len(sent.Attempts) > 50 {
				sent.Attempts = sent.Attempts[1:]
			}
			sent.Count++
			checkpoint, err := json.Marshal(sent)
			if err != nil {
				return err
			}
			_, err = t.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET checkpoint=$2 WHERE id=$1", job.ID, checkpoint)
			return err
		}
		wait := previous
		wait.pause(now, until)
		step.NotBefore = until
		step.Checkpoint, err = json.Marshal(wait)
		if err != nil {
			return err
		}
		// Publish the wait while the rule is still locked. Otherwise an
		// edit could miss this continuation and block a replacement URL.
		return FinishJobTx(ctx, t.Tx, job, step)
	})
	var issue *workflows.Issue
	if err != nil {
		switch {
		case errors.Is(err, records.ErrForbidden), errors.Is(err, records.ErrNotFound), errors.Is(err, access.ErrInvalidCredential):
			previous.State = "skipped"
		case errors.Is(err, errHTTPBatchChanged):
			previous.State = "httpBatchChanged"
		case errors.Is(err, workflows.ErrHTTPRecordTooLarge):
			previous.State = "httpRecordTooLarge"
		case errors.Is(err, records.ErrInvalid), errors.As(err, &issue):
			previous.State = "failed"
		default:
			return jobs.Step{}, err
		}
		if !previous.FailedSince.IsZero() || !previous.DrainThrough.IsZero() {
			return r.finishOutgoing(ctx, job, ticket, previous, nil, nil)
		}
		step = jobs.Step{Done: true}
		step.Checkpoint, err = json.Marshal(previous)
		return step, err
	}
	if !step.NotBefore.IsZero() {
		step.Committed = true
		return step, nil
	}
	response, sendErr := r.workflowRequests.Request(ctx, job.ID, payload)
	attempt := sent.Attempts[len(sent.Attempts)-1]
	attempt.Status = response.Status
	report := integrations.Delivery{ID: job.ID, Attempts: []integrations.DeliveryAttempt{attempt}}
	report.Report()
	if event := report.Attempts[0].Diagnostic; event != nil {
		log.Printf("webhook attempt: event=%s job=%s code=%s", event.EventID, job.ID, event.Code)
	}
	sent.Attempts[len(sent.Attempts)-1].Status = response.Status
	sent.Status = response.Status
	if sendErr == nil && response.Status >= 200 && response.Status < 300 {
		sent.State = "delivered"
		if sent.FailedSince.IsZero() && sent.DrainThrough.IsZero() {
			step.Done, step.Processed = true, 1
			step.Checkpoint, err = json.Marshal(sent)
			return step, err
		}
	}
	return r.finishOutgoing(ctx, job, ticket, sent, httpAddress(payload), &response)
}
