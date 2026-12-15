package workflows

import (
	"slices"
	"unicode/utf8"

	"mpcrm/internal/core/records"
)

// ValidateDraft limits the editable shape without binding a graph to its
// environment. A draft can have no start, unresolved names and missing edges.
// Publication checks the complete graph against a catalog and pinned children.
func (d Definition) ValidateDraft() error {
	bad := func(key string) error { return &Issue{Input: key} }
	if !slices.Contains([]string{"", "object", "record", "selection"}, d.Scope) {
		return bad("scope")
	}
	if d.Nodes == nil || len(d.Nodes) > MaxNodes {
		return bad("nodes")
	}
	if !validParams(d.Parameters) {
		return bad("parameters")
	}
	if utf8.RuneCountInString(d.Button.Label) > 120 {
		return bad("button.label")
	}
	if d.Button.Position < -100 || d.Button.Position > 100 {
		return bad("button.position")
	}
	if !slices.Contains([]string{"", "bolt", "play", "check", "send", "edit", "copy", "clock", "mail", "file", "user", "star", "flag"}, d.Button.Icon) {
		return bad("button.icon")
	}
	if !slices.Contains([]string{"", "blue", "green", "teal", "orange", "red", "purple", "pink", "slate"}, d.Button.Color) {
		return bad("button.color")
	}
	if !slices.Contains([]string{"", "outline", "solid", "soft", "ghost", "link"}, d.Button.Variant) {
		return bad("button.variant")
	}
	for i, v := range d.Placements {
		if !slices.Contains([]string{"button", "api"}, v) || slices.Contains(d.Placements[:i], v) {
			return bad("placements")
		}
	}
	if key := d.Trigger.WebhookKey; key != "" && !records.ValidID(key) {
		return bad("trigger.webhookKey")
	}
	for _, event := range d.Trigger.Events {
		if !slices.Contains([]string{"create", "update", "restore", "delete"}, event) && !(d.Object == "Task" && slices.Contains([]string{"task_assigned", "task_completed", "task_cancelled", "task_reopened", "task_rescheduled"}, event)) {
			return bad("trigger.events")
		}
	}
	if d.Compensation != "" && !ValidName(d.Compensation) {
		return bad("compensation")
	}
	for id, n := range d.Nodes {
		if !ValidName(id) {
			return &Issue{Node: id, Input: "key"}
		}
		if field := n.draftIssue(); field != "" {
			return &Issue{Node: id, Input: field}
		}
	}
	return nil
}

func (n Node) draftIssue() string {
	switch n.Kind {
	case "read", "command", "compound-command", "condition", "call", "foreach", "http", "wait", "approval", "form", "end":
	default:
		return "kind"
	}
	if n.Next != "" && !ValidName(n.Next) {
		return "next"
	}
	if n.Else != "" && !ValidName(n.Else) {
		return "else"
	}
	if n.Process != "" && !ValidName(n.Process) {
		return "process"
	}
	if n.Destination != "" && !records.ValidID(n.Destination) {
		return "destination"
	}
	if n.Limit < 0 || n.Limit > MaxIterations {
		return "limit"
	}
	if n.Seconds < 0 || n.Seconds > 31536000 {
		return "seconds"
	}
	if !validParams(n.Form) {
		return "form"
	}
	if n.Kind != "form" && n.Kind != "approval" && n.Task != (Task{}) {
		return "task"
	}
	if utf8.RuneCountInString(n.Task.Title) > 256 || utf8.RuneCountInString(n.Task.Description) > 4096 {
		return "task"
	}
	if n.Kind != "approval" && (n.Task.Approve != "" || n.Task.Reject != "") ||
		utf8.RuneCountInString(n.Task.Approve) > 120 || utf8.RuneCountInString(n.Task.Reject) > 120 {
		return "task"
	}
	if !n.ID.validOptional() {
		return "id"
	}
	if !n.Test.validOptional() {
		return "test"
	}
	if !n.Items.validOptional() {
		return "items"
	}
	if !n.Assignee.validOptional() {
		return "assignee"
	}
	if !n.With.validDraft() {
		return "with"
	}
	if n.Commands != nil && (len(n.Commands) == 0 || len(n.Commands) > 32) {
		return "commands"
	}
	for _, cmd := range n.Commands {
		switch cmd.Op {
		case "create", "update", "delete", "transition", "link", "unlink":
		default:
			return "commands"
		}
		if !cmd.ID.validOptional() || !cmd.Version.validOptional() || !cmd.TargetID.validOptional() || !cmd.Values.validDraft() {
			return "commands"
		}
	}
	return ""
}

func (b Binding) validOptional() bool {
	if b.Literal != nil {
		return len(b.Literal) > 0 && b.Ref == "" && b.Expression == ""
	}
	return b.Ref == "" || b.Expression == ""
}

func (bindings Bindings) validDraft() bool {
	for _, b := range bindings {
		if b.empty() || !b.validOptional() {
			return false
		}
	}
	return true
}
