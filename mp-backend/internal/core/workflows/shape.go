package workflows

import (
	"math"
	"slices"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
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
	if !slices.Contains([]string{"", "webhook", "dateField", "schedule", "action"}, d.DraftTrigger) {
		return bad("trigger")
	}
	if d.ActionKey != "" && (!ValidName(d.ActionKey) || len(d.Placements) != 0 || d.Button != (Button{})) {
		return bad("actionKey")
	}
	if !d.TriggerPosition.valid() {
		return bad("triggerPosition")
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
	if !slices.Contains([]string{"", "toolbar", "menu"}, d.Button.Placement) {
		return bad("button.placement")
	}
	if !fieldtypes.ValidOptionIcon(d.Button.Icon) || d.Button.HideIcon && (d.Button.Icon != "" || d.Button.IconOnly) {
		return bad("button.icon")
	}
	if color := d.Button.Color; color != "" && color != "slate" && !slices.Contains(fieldtypes.CatalogColors(), color) {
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
	if issue := d.Trigger.draftIssue(d.Object); issue != "" {
		return bad("trigger." + issue)
	}
	if d.Compensation != "" && !ValidName(d.Compensation) {
		return bad("compensation")
	}
	return (Graph{Start: d.Start, Nodes: d.Nodes}).checkShape(map[string]bool{}, 0)
}

func (p *Position) valid() bool {
	return p == nil || !(math.IsInf(p.X, 0) || math.IsInf(p.Y, 0) || math.IsNaN(p.X) || math.IsNaN(p.Y))
}

func (g Graph) checkShape(seen map[string]bool, depth int) error {
	if g.Nodes == nil || len(seen)+len(g.Nodes) > MaxNodes || depth >= MaxDepth {
		return &Issue{Input: "nodes"}
	}
	for id := range g.Nodes {
		if !ValidName(id) || seen[id] {
			return &Issue{Node: id, Input: "key"}
		}
		seen[id] = true
	}
	for id, n := range g.Nodes {
		if field := n.draftIssue(); field != "" {
			return &Issue{Node: id, Input: field}
		}
		if n.Kind == "parallel" {
			if len(n.Branches) < 2 || len(n.Branches) > MaxBranches {
				return &Issue{Node: id, Input: "branches"}
			}
			for _, branch := range n.Branches {
				if err := branch.checkShape(seen, depth+1); err != nil {
					return err
				}
			}
		} else if n.Branches != nil {
			return &Issue{Node: id, Input: "branches"}
		}
		if n.Body != nil {
			if n.Kind != "foreach" || n.Process != "" || len(n.With) > 0 {
				return &Issue{Node: id, Input: "body"}
			}
			if err := n.Body.checkShape(seen, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func (n Node) draftIssue() string {
	if n.Mode != "" && (n.Kind != "call" || n.Mode != "inputs" && n.Mode != "context" || n.Mode == "context" && len(n.With) != 0) {
		return "mode"
	}
	move := n.Kind == "command" && len(n.Commands) == 1 && n.Commands[0].MovesTask()
	if n.Delivery != "" {
		if n.Kind != "form" && !move || n.Delivery != "inline" && n.Delivery != "task" {
			return "delivery"
		}
	}
	if n.Task.Decision != "" && (n.Kind != "approval" || n.Task.Decision != "approve" && n.Task.Decision != "reject") {
		return "task"
	}
	if n.Query != nil && (n.Kind != "read" || !n.Query.valid()) {
		return "query"
	}
	if utf8.RuneCountInString(n.Label) > 120 {
		return "label"
	}
	if !n.Position.valid() {
		return "position"
	}
	if !n.Result.validOptional() || n.Kind != "end" && !n.Result.empty() {
		return "result"
	}
	switch n.Kind {
	case "read", "command", "compound-command", "condition", "call", "foreach", "parallel", "http", "wait", "approval", "form", "end":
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
	if n.Kind == "approval" && (n.Form["approved"].Kind != "" || n.Form["comment"].Kind != "") {
		return "form"
	}
	if n.Task.Fields != nil && !n.Task.Fields.validDraft() {
		return "task"
	}
	if n.Kind != "form" && n.Kind != "approval" && !move && n.Task != (Task{}) {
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
	if n.Condition != nil && (n.Kind != "condition" || !n.Test.empty() || !n.Condition.validDraft()) {
		return "condition"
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
	if n.HTTP != nil && (n.Kind != "http" || !n.validHTTP()) {
		return "http"
	}
	if n.Commands != nil && (len(n.Commands) == 0 || len(n.Commands) > 32) {
		return "commands"
	}
	for _, cmd := range n.Commands {
		switch cmd.Op {
		case "create", "update", "delete", "restore", "transition", "link", "unlink":
		default:
			return "commands"
		}
		if !cmd.ID.validOptional() || !cmd.Version.validOptional() || !cmd.TargetID.validOptional() || !cmd.Values.validDraft() {
			return "commands"
		}
		if cmd.MoveResponsible != nil && (n.Kind != "command" || n.Delivery == "inline" || !cmd.MovesTask() || !cmd.MoveResponsible.validOptional()) {
			return "moveResponsible"
		}
		if src := cmd.TaskSource; src != nil {
			if cmd.Object != "Task" || cmd.Op != "update" || !src.ListID.validOptional() || !src.BoardID.validOptional() ||
				src.CRMObject != "" && (!src.ListID.empty() || !metadata.ValidObjectKey(src.CRMObject)) {
				return "taskSource"
			}
		}
	}
	return ""
}

func (b Binding) validOptional() bool {
	if b.Draft != nil {
		return (b.Draft.Kind == "json" || b.Draft.Kind == "expression") && b.Ref == "" && b.Expression == "" && b.Literal == nil
	}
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
