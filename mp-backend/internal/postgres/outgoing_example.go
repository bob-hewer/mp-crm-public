package postgres

import (
	"context"
	"encoding/json"
	"sync"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// An example runs under the current editor's grants, never the publisher's.
// Keep the real requests local and release the transaction before any I/O.
func (r *RecordRepository) OutgoingExample(ctx context.Context, p access.Principal, input integrations.ExampleInput, send bool) (integrations.OutgoingExample, error) {
	var result integrations.OutgoingExample
	var requests []workflows.HTTPPayload
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		if send && input.PreparedAt.IsZero() || !send && (!input.PreparedAt.IsZero() || input.Version != 0) {
			return records.ErrInvalid
		}
		var previous integrations.OutgoingRule
		if input.ID != "" {
			if !records.ValidID(input.ID) || input.Revision < 1 || input.Revision > records.MaxSafeInteger {
				return records.ErrInvalid
			}
			var err error
			previous, _, err = r.loadOutgoing(t, input.ID, false)
			if err != nil {
				return err
			}
			if previous.Revision != input.Revision {
				return records.ErrConflict
			}
		} else if input.Revision != 0 {
			return records.ErrInvalid
		}
		rule := input.OutgoingRule
		// ApplySaved resolves the additional URL in place. Keep the
		// editor's redaction flags separate from the decrypted request.
		if input.Additional != nil {
			extra := *input.Additional
			rule.Additional = &extra
		}
		if err := rule.ApplySaved(previous.WorkingCopy()); err != nil {
			return err
		}
		if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
			return err
		}
		result.PreparedAt = t.evaluationTime
		if send {
			result.PreparedAt = input.PreparedAt
		}
		ticket, version, err := t.exampleTicket(rule, input.RecordID)
		if err != nil {
			return err
		}
		result.Version = version
		payload, err := t.renderOutgoing(rule, p.SubjectID, ticket, result.PreparedAt, input.Values)
		if err != nil {
			return err
		}
		if send && input.Version != result.Version {
			return records.ErrConflict
		}
		result.Method = payload.Method
		if !input.KeepHeaders {
			result.Headers = payload.Headers
		}
		if !input.KeepBody {
			result.ContentType = workflows.HTTPContentType(payload.Body)
			result.Body = string(payload.Body)
		}
		add := func(slot string, keep bool) {
			item := integrations.ExampleRecipient{Destination: slot}
			if !keep {
				item.URL = payload.URL
			}
			result.Items = append(result.Items, item)
			requests = append(requests, payload)
		}
		add("primary", input.KeepURL)
		if a := rule.Additional; a != nil {
			// Both URLs are validated literals. Everything else is shared,
			// including the exact rendered body and record projection.
			payload.Origin = a.Origin
			payload.URL, err = (workflows.HTTPOptions{URL: a.URL, Origin: a.Origin}).Address(nil, false)
			if err != nil {
				return err
			}
			add("additional", input.Additional.KeepURL)
		}
		return nil
	})
	if err != nil {
		return integrations.OutgoingExample{}, err
	}
	if send {
		var group sync.WaitGroup
		for i, req := range requests {
			group.Go(func() {
				item := &result.Items[i]
				resp, err := r.workflowRequests.Request(ctx, records.NewID(), req)
				if err != nil {
					item.Failed = true
					return
				}
				item.Status = resp.Status
				// A receiver may echo any part of the original request.
				if item.URL != "" && !input.KeepBody && !input.KeepHeaders {
					item.Response = exampleResponse(resp.Body)
				}
			})
		}
		group.Wait()
	}
	return result, nil
}

func exampleResponse(body any) string {
	if body == nil {
		return ""
	}
	if text, ok := body.(string); ok {
		return text
	}
	data, _ := json.Marshal(body)
	return string(data)
}

// Reuse the worker's rendering path without enqueuing a ticket. A sample
// never fabricates a change, even when no event satisfies the trigger.
func (t *recordTx) exampleTicket(rule integrations.OutgoingRule, id string) (outgoingTicket, int64, error) {
	var ticket outgoingTicket
	if rule.Scope != "record" {
		if id != "" {
			return ticket, 0, records.ErrInvalid
		}
		return outgoingTicket{Source: "test"}, 0, nil
	}
	if !records.ValidID(id) {
		return ticket, 0, records.ErrInvalid
	}
	ref := records.Ref{Object: rule.Object, ID: id}
	version, err := t.recordVersion(ref, false)
	if err != nil {
		return ticket, 0, err
	}
	ticket = outgoingTicket{Source: "test", RecordID: id, Version: version}
	if rule.HTTP.BodyMode != "changes" && !rule.Trigger.Pipeline {
		return ticket, version, nil
	}
	view, err := t.historyView(ref)
	if err != nil {
		return ticket, 0, err
	}
	query := records.HistoryQuery{Limit: 1}
	if rule.Trigger.Pipeline {
		query.Action, query.Field = "update", t.pipelines[rule.Object].Field
	}
	page, err := t.historyPage(ref, query, view)
	if err != nil {
		return ticket, 0, err
	}
	if len(page.Items) == 0 {
		if rule.HTTP.BodyMode == "changes" {
			return ticket, 0, records.ErrNotFound
		}
		return ticket, version, nil
	}
	// A transition supplies context.from/to even in a test request. Only a
	// changes body takes its event identity and time from the journal.
	ticket.EventID = page.Items[0].EventID
	if rule.HTTP.BodyMode == "changes" {
		ticket.Source = ""
	}
	return ticket, version, nil
}
