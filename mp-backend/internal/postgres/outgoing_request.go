package postgres

import (
	"reflect"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (ticket outgoingTicket) validSource() bool {
	if len(ticket.Batch) > 0 && (ticket.Source != "action" || ticket.Batch[0] != ticket.RecordID || !validRecordIDs(ticket.Batch)) {
		return false
	}
	if ticket.Source == "action" {
		return records.ValidID(ticket.LaunchID) && ticket.EventID == 0 && (ticket.RecordID == "" && ticket.Version == 0 || records.ValidID(ticket.RecordID) && ticket.Version > 0)
	}
	if ticket.LaunchID != "" {
		return false
	}
	if ticket.Source == "schedule" {
		return ticket.EventID == 0 && ticket.RecordID == "" && ticket.Version == 0
	}
	if ticket.Source == "read" || ticket.Source == "date" {
		return ticket.EventID == 0 && records.ValidID(ticket.RecordID) && ticket.Version > 0
	}
	return (ticket.Source == "" || ticket.Source == "pipeline") && ticket.EventID > 0
}

func (t *recordTx) renderOutgoing(rule integrations.OutgoingRule, actor string, ticket outgoingTicket, started time.Time, sample map[string]any) (workflows.HTTPPayload, error) {
	var empty workflows.HTTPPayload
	d := rule.Definition()
	f := d.InitialFrame()
	f.Put("context.actor", "uuid", actor)
	node := d.Nodes[d.Start]
	if sample != nil || ticket.Source == "test" {
		if err := rule.Parameters.Bind(f, "input", sample); err != nil {
			return empty, err
		}
		if err := t.checkWorkflowTargets(rule.Parameters, f, "input"); err != nil {
			return empty, err
		}
	}
	switch ticket.Source {
	case "test":
		if rule.Scope != "record" {
			return node.HTTPPayload(f, nil)
		}
	case "action":
		if !ticket.Started.IsZero() {
			started = ticket.Started
		}
		caller, frame, err := t.outgoingActionFrame(ticket, rule)
		f = frame
		if err != nil {
			return empty, err
		}
		if rule.Scope != "record" {
			return node.HTTPPayload(f, nil)
		}
		if node.NeedsHTTPRecord() {
			ids := ticket.Batch
			if len(ids) == 0 {
				ids = []string{ticket.RecordID}
			}
			var items []*workflows.HTTPRecord
			for _, id := range ids {
				item, err := t.outgoingActionRecord(caller, rule, id, started)
				if err != nil {
					return empty, err
				}
				items = append(items, item)
			}
			f.Put("context.id", "uuid", ticket.RecordID)
			f.Put("context.version", "integer", ticket.Version)
			return node.HTTPPayload(f, items...)
		}
		if err := caller.checkOutgoingRecord(records.Ref{Object: rule.Object, ID: ticket.RecordID}, "action", rule); err != nil {
			return empty, err
		}
	case "schedule":
		if !rule.Trigger.Scheduled() {
			return empty, records.ErrForbidden
		}
		return node.HTTPPayload(f, nil)
	}
	ref := records.Ref{Object: rule.Object, ID: ticket.RecordID}
	version, event := ticket.Version, ticket.Source
	var from, to string
	var err error
	pipeline := ticket.Source == "pipeline" || ticket.Source == "test" && ticket.EventID > 0 && rule.Trigger.Pipeline
	if pipeline {
		m := t.pipelines[rule.Object]
		if !rule.Trigger.Pipeline || m == nil {
			return empty, records.ErrForbidden
		}
		var changedAt time.Time
		var eventVersion int64
		err = t.QueryRow(t.ctx, `SELECT record_id::text,version,changed_at,values_before->'columns'->>$3,values_after->'columns'->>$3
		  FROM `+recordChanges+` WHERE event_id=$1 AND object_key=$2 AND action='update' FOR SHARE`, ticket.EventID, ref.Object, m.Field).Scan(&ref.ID, &eventVersion, &changedAt, &from, &to)
		if err != nil {
			return empty, err
		}
		if ticket.Source == "pipeline" {
			version, started = eventVersion, changedAt
		}
		view, err := t.historyView(ref)
		if err != nil {
			return empty, err
		}
		if !view.allowed(m.Field, m.Field) {
			return empty, records.ErrForbidden
		}
	} else if ticket.EventID > 0 {
		err = t.QueryRow(t.ctx, "SELECT record_id::text,version,action FROM "+recordChanges+" WHERE event_id=$1 AND object_key=$2 FOR SHARE", ticket.EventID, ref.Object).Scan(&ref.ID, &version, &event)
		if err != nil {
			return empty, err
		}
	} else if event == "read" && !rule.Trigger.HasEvent("read") || event == "date" && rule.Trigger.DateField == "" {
		return empty, records.ErrForbidden
	}
	if event == "purge" {
		// Purge leaves no readable row. Only administrators can subscribe,
		// and the shared HTTP validator permits no record projection here.
		if !t.decisions[rule.Object].Admin || !rule.Trigger.HasEvent("purge") {
			return empty, records.ErrForbidden
		}
	} else if err := t.checkOutgoingRecord(ref, event, rule); err != nil {
		return empty, err
	}
	f.Put("context.id", "uuid", ref.ID)
	f.Put("context.version", "integer", version)
	if pipeline {
		f.Put("context.from", "text", from)
		f.Put("context.to", "text", to)
	}
	var body *workflows.HTTPRecord
	if node.NeedsHTTPRecord() {
		body = &workflows.HTTPRecord{Object: ref.Object, ID: ref.ID, Event: event, Timestamp: started}
		if ticket.Source == "" {
			body, err = t.httpEvent(body, node.HTTP, ticket.EventID)
		} else {
			body, err = t.httpRecordValues(body, node.HTTP)
		}
		if err != nil {
			return empty, err
		}
	}
	return node.HTTPPayload(f, body)
}

func (t *recordTx) outgoingActionRecord(caller *recordTx, rule integrations.OutgoingRule, id string, started time.Time) (*workflows.HTTPRecord, error) {
	ref := records.Ref{Object: rule.Object, ID: id}
	for _, reader := range []*recordTx{caller, t} {
		if err := reader.checkOutgoingRecord(ref, "action", rule); err != nil {
			return nil, err
		}
	}
	item := workflows.HTTPRecord{Object: ref.Object, ID: id, Event: "action", Timestamp: started}
	body, err := t.httpRecordValues(&item, &rule.HTTP)
	if err != nil || caller.actor.SubjectID == t.actor.SubjectID {
		return body, err
	}
	visible, err := caller.httpRecordValues(&workflows.HTTPRecord{Object: ref.Object, ID: id, Event: "action", Timestamp: started}, &rule.HTTP)
	if err != nil {
		return nil, err
	}
	// Relationships can have different visible members for caller and publisher.
	for k, value := range body.Data {
		if other, ok := visible.Data[k]; !ok || !reflect.DeepEqual(value, other) {
			delete(body.Data, k)
		}
	}
	return body, nil
}

// Even a custom body or a request with no body can identify the record.
// Resolve the row and its actual field scopes before rendering either.
func (t *recordTx) checkOutgoingRecord(ref records.Ref, event string, rule integrations.OutgoingRule) error {
	plan := t.baseSelection(ref.Object)
	if event == "delete" {
		plan = t.trashSelection(ref.Object)
	}
	var mask metadata.RowScopes
	stmt := "SELECT " + plan.mask + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, ref.ID)
	if err := t.QueryRow(t.ctx, stmt, plan.args...).Scan(&mask); err != nil {
		return err
	}
	if field := rule.Trigger.DateField; event == "date" && !t.decisions[ref.Object].PermitsValue("read", mask, field, field) {
		return records.ErrForbidden
	}
	return t.checkAccessWith(relationScopes{ref: mask}, ref, "read", rule.HTTP.BodyFields)
}
