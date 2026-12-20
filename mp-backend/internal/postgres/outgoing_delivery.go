package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingTicket struct {
	RuleID   string `json:"ruleId"`
	Revision int64  `json:"revision"`
	EventID  int64  `json:"eventId,omitempty"`
	Source   string `json:"source,omitempty"`
	RecordID string `json:"recordId,omitempty"`
	Version  int64  `json:"version,omitempty"`
}

func (r *RecordRepository) loadOutgoing(t *recordTx, id string, edit bool) (integrations.OutgoingRule, string, error) {
	var rule integrations.OutgoingRule
	var actor string
	var sealed []byte
	rule.ID = id
	lock := " FOR SHARE"
	if edit {
		lock = " FOR UPDATE"
	}
	err := t.QueryRow(t.ctx, "SELECT revision,actor::text,label,active,object_key,scope,trigger,sealed FROM "+outgoingRules+" WHERE id=$1"+lock, id).Scan(
		&rule.Revision, &actor, &rule.Label, &rule.Active, &rule.Object, &rule.Scope, &rule.Trigger, &sealed)
	if err != nil {
		return rule, "", err
	}
	err = r.outgoing.OpenRule(&rule, actor, sealed)
	return rule, actor, err
}

func (r *RecordRepository) outgoingPayload(t *recordTx, job jobs.Job, ticket outgoingTicket) (workflows.HTTPPayload, error) {
	var empty workflows.HTTPPayload
	if err := t.outgoingAccess("update"); err != nil {
		return empty, err
	}
	rule, actor, err := r.loadOutgoing(t, ticket.RuleID, false)
	if err != nil {
		return empty, err
	}
	if !rule.Active || rule.Revision != ticket.Revision || actor != job.SubjectID {
		return empty, records.ErrForbidden
	}
	if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
		return empty, err
	}
	payload, err := t.renderOutgoing(rule, actor, ticket, job.CreatedAt)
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
	err := r.run(ctx, access.Principal{SubjectID: job.SubjectID}, func(t *recordTx) error {
		var err error
		payload, err = r.outgoingPayload(t, job, ticket)
		return err
	})
	var issue *workflows.Issue
	state, status := "skipped", 0
	step := jobs.Step{Done: true}
	switch {
	case err == nil:
		response, sendErr := r.workflowRequests.Request(ctx, job.ID, payload)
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
