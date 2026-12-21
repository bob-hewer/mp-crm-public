package postgres

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Plan the entire selection before any send. Count the actual encoded bytes,
// including array brackets and separators. Only boundaries survive a wait.
func httpBatchEnds(n workflows.Node, count int, project func(int) (*workflows.HTTPRecord, error)) ([]int, error) {
	limit := integrations.MaxDeliveryBytes
	if n.DirectHTTP() {
		limit = workflows.MaxRequestBytes
	}
	size, overhead := 1, 0
	if n.HTTP.BatchSize != nil {
		size, overhead = *n.HTTP.BatchSize, 2
	}
	if size < 1 || size > records.MaxRequestRecords || count < 1 {
		return nil, records.ErrInvalid
	}
	var ends []int
	start, used := 0, 0
	for i := range count {
		record, err := project(i)
		if err != nil {
			return nil, err
		}
		raw, err := json.Marshal(record)
		if err != nil {
			return nil, records.ErrInvalid
		}
		if len(raw)+overhead > limit {
			return nil, workflows.ErrHTTPRecordTooLarge
		}
		if i > start && (i-start == size || used+1+len(raw) > limit) {
			ends = append(ends, i)
			start = i
		}
		if i == start {
			used = overhead + len(raw)
		} else {
			used += 1 + len(raw)
		}
	}
	return append(ends, count), nil
}

const httpPlan = "_httpBatchEnds"
const httpBatchDigest = "_httpBatchDigest"

var errHTTPBatchChanged = errors.New("HTTP batch changed before retry")

// One HTTP step reuses the workflow iteration counter for its batch number.
// Pin every boundary on the first pass. Only the current iteration is ever
// reprojected on a retry, so earlier responses cannot change the grouping.
func (s *continuation) httpSelection(t *recordTx, n workflows.Node) ([]string, bool, error) {
	selection, _ := s.frame["context.ids"].Data.([]any)
	ids := make([]string, len(selection))
	for i, value := range selection {
		ids[i], _ = value.(string)
	}
	if !validRecordIDs(ids) || len(ids) == 0 {
		return nil, false, records.ErrInvalid
	}
	var ends []int
	if raw, ok := s.frame[httpPlan].Data.(string); ok {
		if json.Unmarshal([]byte(raw), &ends) != nil {
			return nil, false, records.ErrInvalid
		}
	} else {
		var err error
		ends, err = httpBatchEnds(n, len(ids), func(i int) (*workflows.HTTPRecord, error) { return s.httpRecord(t, n.HTTP, ids[i]) })
		if err != nil {
			return nil, false, err
		}
		raw, err := json.Marshal(ends)
		if err != nil {
			return nil, false, err
		}
		s.frame.Put(httpPlan, "text", string(raw))
	}
	if s.iteration < 0 || s.iteration >= len(ends) {
		return nil, false, records.ErrInvalid
	}
	start, end := 0, ends[s.iteration]
	if s.iteration > 0 {
		start = ends[s.iteration-1]
	}
	if start < 0 || start >= end || end > len(ids) {
		return nil, false, records.ErrInvalid
	}
	return ids[start:end], s.iteration+1 < len(ends), nil
}

func (s *continuation) httpPayload(t *recordTx, n workflows.Node) (workflows.HTTPPayload, bool, error) {
	var empty workflows.HTTPPayload
	if !n.NeedsHTTPRecord() {
		payload, err := n.HTTPPayload(s.frame)
		return payload, false, err
	}
	ids, more := []string{s.RecordID}, false
	if s.RecordID == "" {
		var err error
		ids, more, err = s.httpSelection(t, n)
		if err != nil {
			return empty, false, err
		}
	}
	var items []*workflows.HTTPRecord
	for _, id := range ids {
		record, err := s.httpRecord(t, n.HTTP, id)
		if err != nil {
			return empty, false, err
		}
		items = append(items, record)
	}
	payload, err := n.HTTPPayload(s.frame, items...)
	if len(payload.Body) > integrations.MaxDeliveryBytes {
		return empty, false, workflows.ErrHTTPRecordTooLarge
	}
	return payload, more, err
}

func (s *continuation) httpRecord(t *recordTx, options *workflows.HTTPOptions, id string) (*workflows.HTTPRecord, error) {
	if id == "" || s.frame["context.purged"].Data == true || options.BodyMode == "fields" && len(options.BodyFields) == 0 {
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
	body := &workflows.HTTPRecord{Object: s.Object, ID: id, Timestamp: started, Event: kind}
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
