package postgres

import (
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (s *continuation) httpRecord(t *recordTx, options *workflows.HTTPOptions) (*workflows.HTTPRecord, error) {
	if s.RecordID == "" || s.frame["context.purged"].Data == true || options.BodyMode == "fields" && len(options.BodyFields) == 0 {
		return nil, records.ErrInvalid
	}
	// Parallel branches and loop bodies have their own durable continuations.
	// The root holds the original trigger, including across waits and retries.
	parent, cause, started := s.Parent, s.Cause, s.createdAt
	for depth := s.depth; parent != ""; depth-- {
		if depth <= 0 {
			return nil, records.ErrInvalid
		}
		err := t.QueryRow(t.ctx, `SELECT coalesce(parent::text,''),cause,created_at FROM `+workflowRuns+`
 WHERE id=$1 AND actor=$2 AND credential=$3`, parent, s.actor.SubjectID, s.actor.KeyID).
			Scan(&parent, &cause, &started)
		if err != nil {
			return nil, err
		}
	}
	kind, details, _ := strings.Cut(cause, ":")
	body := &workflows.HTTPRecord{Object: s.Object, ID: s.RecordID, Timestamp: started, Event: kind}
	if options.BodyMode == "changes" && kind != "event" {
		return nil, records.ErrInvalid
	}
	switch kind {
	case "run":
		body.Event = "button"
		if s.actor.KeyID != "" {
			body.Event = "api"
		}
	case "event":
		raw, _, _ := strings.Cut(details, ":")
		eventID, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil, records.ErrInvalid
		}
		return t.httpEvent(body, options, eventID)
	}
	return t.httpRecordValues(body, options)
}

func (t *recordTx) httpEvent(body *workflows.HTTPRecord, options *workflows.HTTPOptions, eventID int64) (*workflows.HTTPRecord, error) {
	// Match the linked journal ID exactly. A newer edit of this row cannot
	// replace the original change, even when it fired the same workflow.
	const event = ` FROM ` + recordChanges + ` WHERE event_id=$1 AND object_key=$2 AND record_id=$3`
	if options.BodyMode == "changes" {
		var row historyRow
		row.EventID, row.Object, row.ID = eventID, body.Object, body.ID
		err := t.QueryRow(t.ctx, `SELECT action,changed_at,actor_id::text,values_before,values_after`+event, eventID, body.Object, body.ID).
			Scan(&row.Action, &row.At, &row.ActorID, &row.before, &row.after)
		if err != nil {
			return nil, err
		}
		item, visible, err := t.projectHistoryEvent(row)
		if err != nil {
			return nil, err
		}
		if !visible {
			return nil, records.ErrForbidden
		}
		body.Event, body.Timestamp = item.Action, item.At
		body.Data = map[string]any{"before": item.Before, "after": item.After}
		return body, nil
	}
	err := t.QueryRow(t.ctx, `SELECT action,changed_at`+event, eventID, body.Object, body.ID).Scan(&body.Event, &body.Timestamp)
	if err != nil {
		return nil, err
	}

	return t.httpRecordValues(body, options)
}

func (t *recordTx) httpRecordValues(body *workflows.HTTPRecord, options *workflows.HTTPOptions) (*workflows.HTTPRecord, error) {
	body.Timestamp = body.Timestamp.UTC()
	query := records.Query{ID: body.ID, Fields: options.BodyFields, Limit: 1}
	plan, err := t.querySelection(body.Object, &query)
	if err != nil {
		return nil, err
	}
	if body.Event == "delete" {
		// A soft deletion leaves a readable row in trash. Keep the checked
		// field projection while switching to the trash visibility predicate.
		trash := t.trashSelection(body.Object)
		trash.from += " AND o.id=" + addArg(&trash.args, body.ID)
		trash.fields, trash.deletedAt = plan.fields, []time.Time{}
		plan = trash
	}
	page, err := t.pageFromSelection(body.Object, query, plan)
	if err != nil {
		return nil, err
	}
	if len(page.Items) != 1 {
		return nil, records.ErrNotFound
	}
	body.Data = page.Items[0].Values
	return body, nil
}
