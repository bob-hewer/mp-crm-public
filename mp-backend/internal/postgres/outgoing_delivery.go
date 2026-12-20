package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingTicket struct {
	LaunchID    string `json:"launchId,omitempty"`
	Destination string `json:"destination"`
	RuleID      string `json:"ruleId"`
	Revision    int64  `json:"revision"`
	EventID     int64  `json:"eventId,omitempty"`
	Source      string `json:"source,omitempty"`
	RecordID    string `json:"recordId,omitempty"`
	Version     int64  `json:"version,omitempty"`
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
	rule.ID = id
	lock := " FOR SHARE"
	if edit {
		lock = " FOR UPDATE"
	}
	err := t.QueryRow(t.ctx, "SELECT revision,actor::text,label,active,object_key,scope,trigger,sealed,primary_since,additional_since,trigger_since FROM "+outgoingRules+" WHERE id=$1"+lock, id).Scan(
		&rule.Revision, &pub.actor, &rule.Label, &rule.Active, &rule.Object, &rule.Scope, &rule.Trigger, &sealed, &pub.primary, &pub.additional, &pub.trigger)
	if err != nil {
		return rule, pub, err
	}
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
	if !rule.Active || rule.Revision < ticket.Revision || actor != job.SubjectID {
		return empty, records.ErrForbidden
	}
	// Render and authorize only this recipient. Changes to the other
	// recipient's allowlist must not interrupt a valid delivery.
	switch ticket.Destination {
	case "", "primary":
		if rule.PrimaryDisabled || pub.primary == 0 || ticket.Revision < pub.primary {
			return empty, records.ErrForbidden
		}
	case "additional":
		if rule.Additional == nil || !rule.Additional.Active || pub.additional == nil || *pub.additional == 0 || ticket.Revision < *pub.additional {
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
	var payload workflows.HTTPPayload
	var until time.Time
	err := r.runMutation(ctx, access.Principal{SubjectID: job.SubjectID}, "", func(t *recordTx) error {
		var err error
		payload, err = r.outgoingPayload(t, job, ticket)
		if err == nil {
			until, err = r.reserveHTTP(t, httpAddress(payload), payload.Interval)
		}
		return err
	})
	var issue *workflows.Issue
	state, status := "skipped", 0
	step := jobs.Step{Done: true}
	switch {
	case err == nil:
		if !until.IsZero() {
			return jobs.Step{NotBefore: until}, nil
		}
		response, sendErr := r.workflowRequests.Request(ctx, job.ID, payload)
		if response.Status == http.StatusTooManyRequests {
			return r.pauseOutgoing(ctx, job, httpAddress(payload), response)
		}
		state, status = "failed", response.Status
		if sendErr == nil && status >= 200 && status < 300 {
			state = "delivered"
			step.Processed = 1
		}
	case errors.Is(err, records.ErrForbidden), errors.Is(err, records.ErrNotFound), errors.Is(err, access.ErrInvalidCredential):
	case errors.Is(err, records.ErrInvalid), errors.As(err, &issue):
		state = "failed"
	default:
		return jobs.Step{}, err
	}
	step.Checkpoint, err = json.Marshal(struct {
		State  string `json:"state"`
		Status int    `json:"status,omitempty"`
	}{state, status})
	return step, err
}

func (r *RecordRepository) pauseOutgoing(ctx context.Context, job jobs.Job, digest []byte, response workflows.HTTPResponse) (jobs.Step, error) {
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	var step jobs.Step
	err := r.runMutation(ctx, access.Principal{SubjectID: job.SubjectID}, "", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, job); err != nil {
			return err
		}
		until, err := r.pauseHTTP(t, digest, response)
		if err != nil {
			return err
		}
		step = jobs.Step{NotBefore: until}
		return finishReservedJobTx(ctx, t.Tx, job, step)
	})
	step.Committed = err == nil
	return step, err
}
