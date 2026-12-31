package recordhttp

import (
	"strconv"
	"strings"

	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const EventHeader = "X-CRM-Event-ID"

func recordTarget(object, id, field string) messages.TargetRef {
	path := []string{}
	if field != "" {
		path = append(path, field)
	}
	return messages.TargetRef{Scope: "record", ObjectKey: object, ID: id, Path: path}
}

// Diagnostic only projects the already authorized problem. Never inspect the
// wrapped error here, as it can contain inaccessible inputs and internal codes.
func (p Problem) Diagnostic(id, action string) *diagnostics.Event {
	if len(p.Issues) == 0 && p.Workflow == nil {
		if id != "" && strings.HasPrefix(action, "outgoing_") && p.Code == "INVALID_RECORD" {
			return diagnostics.Failure(id, action, "invalid_webhook", "workflow", "")
		}
		return nil
	}
	if id == "" {
		id = records.NewID()
	}
	event := &diagnostics.Event{EventID: id, Action: action, Code: p.Code}
	for _, issue := range p.Issues {
		reason := diagnostics.Reason{Target: recordTarget(issue.Object, issue.ID, issue.Field), Attribute: issue.Attribute, Code: issue.Code, Severity: issue.Severity,
			Message: messages.MessageRef{Key: issue.Code, Params: issue.Params}}
		if strings.HasPrefix(issue.Path, "/") {
			parts := strings.Split(issue.Path[1:], "/")
			for i, key := range parts {
				parts[i] = strings.ReplaceAll(strings.ReplaceAll(key, "~1", "/"), "~0", "~")
			}
			reason.Target.Path = parts
			if len(parts) > 1 {
				if index, err := strconv.ParseUint(parts[1], 10, 31); err == nil {
					reason.Row = int(index) + 1
				}
			}
		}
		for _, cause := range issue.CausedBy {
			reason.CausedBy = append(reason.CausedBy, diagnostics.Cause{Target: recordTarget(cause.Object, cause.ID, cause.Field), Action: cause.Action})
		}
		event.Reasons = append(event.Reasons, reason)
	}
	inputs := p.workflowIssues
	if len(inputs) == 0 && p.Workflow != nil {
		inputs = append(inputs, p.Workflow)
	}
	for _, issue := range inputs {
		target := messages.TargetRef{Scope: "workflow", ID: issue.Node, Path: []string{issue.Input}}
		if issue.Row > 0 {
			target.Path = append(target.Path, strconv.Itoa(issue.Row-1))
		}
		if issue.Column != "" {
			target.Path = append(target.Path, issue.Column)
		}
		code := issue.Code
		if code == "" {
			code = "invalid_value"
		}
		message := messages.MessageRef{Key: code}
		if code == "max_length" && issue.Input == "comment" {
			message.Params = map[string]any{"maxLength": workflows.MaxApprovalComment}
		}
		if code == "max_items" {
			message.Params = map[string]any{"maxItems": workflows.MaxIterations}
		}
		event.Additional += issue.Additional
		event.Truncated = event.Additional > 0
		event.Reasons = append(event.Reasons, diagnostics.Reason{Target: target, Label: issue.Label, Row: issue.Row, Code: code, Message: message})
	}
	return event
}
