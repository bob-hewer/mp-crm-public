package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingTicket struct {
	Destination string `json:"destination"`
	RuleID      string `json:"ruleId"`
	Revision    int64  `json:"revision"`
	EventID     int64  `json:"eventId"`
}

// Each enabled recipient accepts tickets from its own continuous run
// of revisions. Zero disables the recipient and nil means it is absent.
type outgoingPublication struct {
	actor      string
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
	err := t.QueryRow(t.ctx, "SELECT revision,actor::text,label,active,object_key,scope,trigger,sealed,primary_since,additional_since FROM "+outgoingRules+" WHERE id=$1"+lock, id).Scan(
		&rule.Revision, &pub.actor, &rule.Label, &rule.Active, &rule.Object, &rule.Scope, &rule.Trigger, &sealed, &pub.primary, &pub.additional)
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
	var ref records.Ref
	var version int64
	ref.Object = rule.Object
	err = t.QueryRow(t.ctx, "SELECT record_id::text,version FROM "+recordChanges+" WHERE event_id=$1 AND object_key=$2 AND action='create' FOR SHARE", ticket.EventID, ref.Object).Scan(&ref.ID, &version)
	if err != nil {
		return empty, err
	}
	// Even a custom body or a request with no body can identify the record.
	// Resolve the live row and its actual field scopes before rendering either.
	plan := t.baseSelection(ref.Object)
	var mask metadata.RowScopes
	stmt := "SELECT " + plan.mask + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, ref.ID)
	if err := t.QueryRow(t.ctx, stmt, plan.args...).Scan(&mask); err != nil {
		return empty, err
	}
	if err := t.checkAccessWith(relationScopes{ref: mask}, ref, "read", rule.HTTP.BodyFields); err != nil {
		return empty, err
	}
	d := rule.Definition()
	f := d.InitialFrame()
	f.Put("context.actor", "uuid", actor)
	f.Put("context.id", "uuid", ref.ID)
	f.Put("context.version", "integer", version)
	node := d.Nodes[d.Start]
	var body *workflows.HTTPRecord
	if node.NeedsHTTPRecord() {
		body, err = t.httpEvent(&workflows.HTTPRecord{Object: ref.Object, ID: ref.ID}, node.HTTP, ticket.EventID)
		if err != nil {
			return empty, err
		}
	}
	payload, err := node.HTTPPayload(f, body)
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
		!records.ValidID(ticket.RuleID) || ticket.Revision <= 0 || ticket.EventID <= 0 {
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
