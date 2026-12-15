package workflows

import (
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func validParams(p Parameters) bool {
	if len(p) > 128 {
		return false
	}
	for k, v := range p {
		if !ValidName(k) || !validKind(v.Kind) || utf8.RuneCountInString(v.Label) > 120 {
			return false
		}
	}
	return true
}

func (p Parameters) declare(f Frame, prefix string) {
	for k, v := range p {
		f.Put(prefix+"."+k, v.Kind, nil)
	}
}

func FieldKind(c *metadata.Catalog, obj, key string) string {
	_, typ, ok := c.RecordField(obj, key)
	if !ok || !records.ReadableField(c, access.Principal{}, obj, key) {
		return ""
	}
	if typ.Relation != "" || len(typ.Attributes) != 1 {
		return "json"
	}
	k := typ.Attributes[0].Kind
	if k == "result" {
		calc, ok := c.Computation(obj, key)
		if !ok {
			return ""
		}
		k = calc.Program.Result
	}
	if !validKind(k) {
		return "json"
	}
	if typ.Collection {
		return k + "[]"
	}
	return k
}

// ReadRelation exposes only unambiguous endpoints already selected by a
// read step. Polymorphic references cannot safely be reduced to bare UUIDs.
func ReadRelation(c *metadata.Catalog, object, key string) string {
	_, typ, ok := c.RecordField(object, key)
	if !ok || (typ.Relation != "one" && typ.Relation != "many") || !records.ReadableField(c, access.Principal{}, object, key) {
		return ""
	}
	return typ.Relation
}

func (cmd Command) Kinds(c *metadata.Catalog) map[string]string {
	kinds := map[string]string{}
	for k := range cmd.Values {
		kinds[k] = FieldKind(c, cmd.Object, k)
	}
	return kinds
}

func (cmd Command) validate(c *metadata.Catalog, f Frame) bool {
	if !c.ObjectUse(cmd.Object).Visible || cmd.Object == "User" {
		return false
	}
	if cmd.Op == "create" {
		if !cmd.ID.empty() || !cmd.Version.empty() {
			return false
		}
	} else if !f.accepts(cmd.ID, "uuid") || !f.accepts(cmd.Version, "integer") {
		return false
	}
	if cmd.Op != "link" && cmd.Op != "unlink" && (!cmd.TargetID.empty() || cmd.TargetObject != "" || cmd.Field != "") {
		return false
	}
	if (cmd.Op == "transition") != (cmd.To != "") {
		return false
	}
	switch cmd.Op {
	case "link", "unlink":
		return len(cmd.Values) == 0 && slices.Contains(c.RelationTargets(cmd.Object, cmd.Field), cmd.TargetObject) && f.accepts(cmd.TargetID, "uuid")
	case "delete":
		return len(cmd.Values) == 0
	case "create", "update", "transition":
		if cmd.Op == "transition" {
			model := c.Definitions().Objects[cmd.Object]
			if model.Settings["pipeline"] == nil {
				return false
			}
		}
		for key, kind := range cmd.Kinds(c) {
			if kind == "" || !records.WritableField(c, access.Principal{}, cmd.Object, key, cmd.Op == "create") || !f.accepts(cmd.Values[key], kind) {
				return false
			}
		}
		return true
	}
	return false
}

func (f Frame) accepts(b Binding, kind string) bool {
	_, err := b.resolve(f, kind, true)
	return err == nil
}

// Validate in topological order. At a join, only outputs present on every
// predecessor can be bound. Repetition is explicit and bounded by foreach.
func (d Definition) Validate(c *metadata.Catalog, children map[string]Definition) error {
	if err := d.ValidateDraft(); err != nil {
		return err
	}
	bad := func(key string) error { return &Issue{Input: key} }
	if !c.ObjectUse(d.Object).Visible || d.Label == "" || len(d.Label) > 256 || d.Scope == "" {
		return bad("object")
	}
	tr := d.Trigger
	if tr.Cron != "" {
		if _, err := jobs.Next(tr.Cron, tr.Zone, time.Now()); err != nil || d.Scope != "object" {
			return bad("trigger.cron")
		}
	} else if tr.Zone != "" {
		return bad("trigger.zone")
	}
	if len(tr.Events) > 0 || tr.DateField != "" || tr.Pipeline {
		if d.Scope != "record" {
			return bad("scope")
		}
		if tr.DateField != "" {
			k := FieldKind(c, d.Object, tr.DateField)
			if k != "datetime" && k != "date" {
				return bad("trigger.dateField")
			}
		}
	}
	if tr.Cron != "" || len(tr.Events) > 0 || tr.Pipeline || tr.DateField != "" {
		for k, p := range d.Parameters {
			if p.Required {
				return bad(k)
			}
		}
	}
	if d.Compensation != "" {
		child, ok := children[d.Compensation]
		if !ok || child.Scope != "object" || len(child.Parameters) > 0 {
			return bad("compensation")
		}
	}
	incoming := map[string]int{}
	edges := map[string][]string{}
	for id, n := range d.Nodes {
		if id == "context" || id == "input" || id == "loop" {
			return &Issue{Node: id, Input: "key"}
		}
		if n.Kind != "end" && !(len(d.Nodes) == 1 && n.Kind == "command" && n.Next == "") {
			edges[id] = []string{n.Next}
		} else if n.Next != "" {
			return &Issue{Node: id, Input: "next"}
		}
		if n.Kind == "condition" || n.Kind == "approval" {
			edges[id] = append(edges[id], n.Else)
		} else if n.Else != "" {
			return &Issue{Node: id, Input: "else"}
		}
		for _, to := range edges[id] {
			if _, ok := d.Nodes[to]; !ok {
				return &Issue{Node: id, Input: "next"}
			}
			incoming[to]++
		}
	}
	if _, ok := d.Nodes[d.Start]; !ok || incoming[d.Start] != 0 {
		return bad("start")
	}
	f := d.InitialFrame()
	d.Parameters.declare(f, "input")
	frames := map[string]Frame{d.Start: f}
	queue := []string{d.Start}
	for i := 0; i < len(queue); i++ {
		id := queue[i]
		current := frames[id]
		if field := d.Nodes[id].validate(c, children, current, id); field != "" {
			return &Issue{Node: id, Input: field}
		}
		for _, to := range edges[id] {
			if frames[to] == nil {
				frames[to] = maps.Clone(current)
			} else {
				for k := range frames[to] {
					if _, ok := current[k]; !ok {
						delete(frames[to], k)
					}
				}
			}
			incoming[to]--
			if incoming[to] == 0 {
				queue = append(queue, to)
			}
		}
	}
	if len(queue) != len(d.Nodes) {
		return bad("unreachable_or_cycle")
	}
	return nil
}

func (d Definition) InitialFrame() Frame {
	f := Frame{}
	f.Put("context.actor", "uuid", nil)
	if d.Scope == "record" {
		f.Put("context.id", "uuid", nil)
	}
	if d.Scope == "selection" {
		f.Put("context.ids", "uuid[]", nil)
	}
	if d.Trigger.Pipeline {
		f.Put("context.from", "text", nil)
		f.Put("context.to", "text", nil)
	}
	return f
}

func (n Node) validate(c *metadata.Catalog, children map[string]Definition, f Frame, id string) string {
	// A command group has no transport, wait or call semantics.
	if n.Kind != "read" && (!n.ID.empty() || n.Object != "" || len(n.Fields) != 0) {
		return "read"
	}
	if n.Kind != "condition" && !n.Test.empty() {
		return "test"
	}
	if n.Kind != "foreach" && (!n.Items.empty() || n.Limit != 0) {
		return "items"
	}
	if n.Kind != "wait" && n.Seconds != 0 {
		return "seconds"
	}
	if n.Kind != "form" && n.Kind != "approval" && !n.Assignee.empty() {
		return "assignee"
	}
	if n.Kind != "command" && n.Kind != "compound-command" && len(n.Commands) > 0 {
		return "commands"
	}
	if n.Kind != "http" && n.Destination != "" {
		return "destination"
	}
	if n.Kind != "call" && n.Kind != "foreach" && n.Process != "" {
		return "process"
	}
	if n.Kind != "http" && n.Kind != "call" && n.Kind != "foreach" && len(n.With) != 0 {
		return "with"
	}
	if n.Kind != "form" && len(n.Form) != 0 {
		return "form"
	}
	switch n.Kind {
	case "command", "compound-command":
		if len(n.Commands) < 1 || n.Kind == "command" && len(n.Commands) != 1 {
			return "commands"
		}
		for _, cmd := range n.Commands {
			if !cmd.validate(c, f) {
				return "commands"
			}
		}
		if n.Commands[len(n.Commands)-1].Op != "delete" {
			f.Put(id+".id", "uuid", nil)
			f.Put(id+".version", "integer", nil)
		}
	case "read":
		if !f.accepts(n.ID, "uuid") || !c.ObjectUse(n.Object).Visible {
			return "id"
		}
		for _, key := range n.Fields {
			k := FieldKind(c, n.Object, key)
			if k == "" || key == "id" || key == "version" {
				return "fields"
			}
			f.Put(id+"."+key, k, nil)
			switch ReadRelation(c, n.Object, key) {
			case "one":
				f.Put(id+"."+key+".id", "uuid", nil)
			case "many":
				f.Put(id+"."+key+".ids", "uuid[]", nil)
			}
		}
		f.Put(id+".id", "uuid", nil)
		f.Put(id+".version", "integer", nil)
	case "condition":
		if !f.accepts(n.Test, "boolean") {
			return "test"
		}
	case "call", "foreach":
		child, ok := children[n.Process]
		if !ok || child.Scope != "object" {
			return "process"
		}
		if n.Kind == "foreach" {
			items, err := n.Items.resolve(f, "", true)
			kind, ok := strings.CutSuffix(items.Kind, "[]")
			if err != nil || !ok || n.Limit < 1 {
				return "items"
			}
			f.Put("loop.item", kind, nil)
			defer delete(f, "loop.item")
		}
		for key, b := range n.With {
			p, ok := child.Parameters[key]
			if !ok || !f.accepts(b, p.Kind) {
				return "with." + key
			}
		}
		for key, p := range child.Parameters {
			if _, ok := n.With[key]; p.Required && !ok {
				return "with." + key
			}
		}
	case "http":
		if n.Destination == "" {
			return "destination"
		}
		for key, b := range n.With {
			if !ValidName(key) || !f.accepts(b, "") {
				return "with." + key
			}
		}
	case "wait":
		if n.Seconds < 1 {
			return "seconds"
		}
	case "approval", "form":
		if !f.accepts(n.Assignee, "uuid") {
			return "assignee"
		}
		if n.Kind == "form" {
			if len(n.Form) == 0 {
				return "form"
			}
			n.Form.declare(f, id)
		} else {
			// RespondWorkflow validates the signed-in assignee's answer
			// and binds it into the frame before resuming either branch.
			f.Put(id+".approved", "boolean", nil)
		}
	case "end":
	default:
		return "kind"
	}
	return ""
}
