package workflows

import (
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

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

func (cmd Command) Kinds(c *metadata.Catalog) map[string]string {
	kinds := map[string]string{}
	// Commands write wire attributes. In particular a Task assignee is
	// selected by its logical field but submitted as assigneeId.
	for attr := range cmd.Values {
		kinds[attr] = ""
		key, ok := c.RecordInputField(cmd.Object, attr)
		if !ok {
			continue
		}
		_, typ, _ := c.RecordField(cmd.Object, key)
		if typ.Collection || typ.Relation == "many" || typ.Relation == "parents" {
			kinds[attr] = FieldKind(c, cmd.Object, key)
			continue
		}
		for _, a := range typ.Attributes {
			if key+a.Suffix == attr {
				kinds[attr] = a.Kind
				if !validKind(a.Kind) {
					kinds[attr] = "json"
				}
				break
			}
		}
	}
	return kinds
}

// A binding containing a literal null matches the backlog. An omitted board
// imposes no board restriction.
func (s TaskSource) Checks() Bindings {
	checks := Bindings{}
	if !s.ListID.empty() {
		checks["list"] = s.ListID
	}
	if !s.BoardID.empty() {
		checks["board"] = s.BoardID
	}
	return checks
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
	if cmd.MoveResponsible != nil && !f.accepts(*cmd.MoveResponsible, "uuid") {
		return false
	}
	if src := cmd.TaskSource; src != nil {
		if src.CRMObject != "" && (!c.TasksEnabled(src.CRMObject) || !c.ObjectUse(src.CRMObject).ManualRelationTarget) {
			return false
		}
		for field, b := range src.Checks() {
			if !f.accepts(b, "uuid") || !records.ReadableField(c, access.Principal{}, "Task", field) {
				return false
			}
		}
	}
	switch cmd.Op {
	case "link", "unlink":
		return len(cmd.Values) == 0 && slices.Contains(c.RelationTargets(cmd.Object, cmd.Field), cmd.TargetObject) && f.accepts(cmd.TargetID, "uuid")
	case "delete", "restore":
		return len(cmd.Values) == 0
	case "create", "update", "transition":
		if cmd.Op == "transition" {
			model := c.Definitions().Objects[cmd.Object]
			if model.Settings["pipeline"] == nil {
				return false
			}
		}
		for attr, kind := range cmd.Kinds(c) {
			key, ok := c.RecordInputField(cmd.Object, attr)
			if !ok || kind == "" || !records.WritableField(c, access.Principal{}, cmd.Object, key, cmd.Op == "create") || !f.accepts(cmd.Values[attr], kind) {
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

// Validate also accepts sets of unpublished definitions during import.
func (d Definition) Validate(c *metadata.Catalog, children map[string]Definition) error {
	pinned := make(map[string]Plan, len(children))
	for key, child := range children {
		pinned[key] = Plan{Definition: child}
	}
	_, err := d.Compile(c, pinned)
	return err
}

// ExecutionNodes flattens only the runtime index. The editor keeps its
// nested draft. A body's entry point is enough at runtime because an
// iteration has an independent, durable continuation of this version.
func (d Definition) ExecutionNodes() map[string]Node {
	flat := make(map[string]Node, len(d.Nodes))
	var add func(map[string]Node)
	add = func(nodes map[string]Node) {
		for id, n := range nodes {
			if n.Body != nil {
				add(n.Body.Nodes)
				n.Body = &Graph{Start: n.Body.Start}
			}
			if len(n.Branches) > 0 {
				n.Branches = slices.Clone(n.Branches)
				for i, b := range n.Branches {
					add(b.Nodes)
					n.Branches[i] = Graph{Start: b.Start}
				}
			}
			flat[id] = n
		}
	}
	add(d.Nodes)
	return flat
}

// PublicationDefinition restores the scopes of a pinned plan before it is
// checked against today's metadata. Only body entries cross scope boundaries.
// Remove visited nodes so joins and invalid cycles cannot recurse indefinitely.
func (p Plan) PublicationDefinition() (Definition, error) {
	d := p.Definition
	remaining := maps.Clone(p.Nodes)
	d.Nodes = make(map[string]Node)
	var collect func(string, map[string]Node)
	collect = func(id string, nodes map[string]Node) {
		n, ok := remaining[id]
		if !ok {
			return
		}
		delete(remaining, id)
		if n.Body != nil {
			n.Body = &Graph{Start: n.Body.Start, Nodes: make(map[string]Node)}
			collect(n.Body.Start, n.Body.Nodes)
		}
		if len(n.Branches) > 0 {
			n.Branches = slices.Clone(n.Branches)
			for i, b := range n.Branches {
				n.Branches[i] = Graph{Start: b.Start, Nodes: map[string]Node{}}
				collect(b.Start, n.Branches[i].Nodes)
			}
		}
		nodes[id] = n
		collect(n.Next, nodes)
		collect(n.Else, nodes)
	}
	collect(d.Start, d.Nodes)
	if len(remaining) != 0 {
		return Definition{}, &Issue{Input: "unreachable_or_cycle"}
	}
	return d, nil
}

func (d Definition) Compile(c *metadata.Catalog, children map[string]Plan) (Plan, error) {
	return d.compile(c, children, false)
}

// Only the standalone HTTP editor can validate a request with no object.
// Published graphs still need an object even for their global actions.
func (d Definition) ValidateOutgoingRequest(c *metadata.Catalog) error {
	global := d.Scope == "global"
	if global {
		if d.Object != "" || !d.Trigger.Empty() {
			return &Issue{Input: "scope"}
		}
		d.Scope = "object"
	}
	_, err := d.compile(c, nil, global)
	return err
}

func (d Definition) compile(c *metadata.Catalog, children map[string]Plan, global bool) (Plan, error) {
	if err := d.validateSettings(c, children, global); err != nil {
		return Plan{}, err
	}
	f := d.InitialFrame()
	d.Parameters.declare(f, "input")
	plan := Plan{Definition: d}
	g := Graph{Start: d.Start, Nodes: d.Nodes}
	if err := g.validate(c.ForWorkflowSteps(), children, f, "", &plan); err != nil {
		return Plan{}, err
	}
	plan.Nodes = d.ExecutionNodes()
	for id, step := range plan.Nodes {
		if step.NeedsHTTPRecord() {
			if issue := step.HTTP.recordIssue(c, d); issue != "" {
				return Plan{}, &Issue{Node: id, Input: issue}
			}
		}
		if step.Delivery == "inline" || children[step.Process].Inline {
			plan.Inline = true
		}
	}
	return plan, nil
}

func (d Definition) validateSettings(c *metadata.Catalog, children map[string]Plan, global bool) error {
	if err := d.ValidateDraft(); err != nil {
		return err
	}
	bad := func(key string) error { return &Issue{Input: key} }
	if d.DraftTrigger != "" {
		return bad("trigger." + d.DraftTrigger)
	}
	if !global && !c.ObjectUse(d.Object).Visible || d.Label == "" || len(d.Label) > 256 || d.Scope == "" {
		return bad("object")
	}
	if !d.Parameters.validTargets(c) {
		return bad("parameters")
	}
	tr := d.Trigger
	if issue := tr.validate(c, d.Object, d.Scope); issue != "" {
		return bad("trigger." + issue)
	}
	if len(tr.EventConditions()) > 0 || tr.DateField != "" || tr.Pipeline {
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
	if tr.Scheduled() || len(tr.EventConditions()) > 0 || tr.Pipeline || tr.DateField != "" {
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
	return nil
}

// Validate each scope in topological order. At a join, only outputs
// available on every predecessor can be bound. A body can read the outer
// frame, but none of its outputs can escape an empty or repeated loop.
func (g Graph) validate(c *metadata.Catalog, children map[string]Plan, f Frame, owner string, root *Plan) error {
	incoming := map[string]int{}
	edges := map[string][]string{}
	for id, n := range g.Nodes {
		if n.Mode == "context" && !root.canForward(children[n.Process]) {
			return &Issue{Node: id, Input: "process"}
		}
		if id == "context" || id == "input" || id == "loop" {
			return &Issue{Node: id, Input: "key"}
		}
		singleCommand := len(g.Nodes) == 1 && n.Kind == "command"
		needsNext := owner == "" && n.Kind != "end" && n.Kind != "parallel" && !singleCommand && n.Task.Decision != "reject"
		if n.Kind == "end" && n.Next != "" || needsNext && n.Next == "" {
			return &Issue{Node: id, Input: "next"}
		}
		branch := n.Kind == "condition" || n.Kind == "approval"
		needsElse := owner == "" && branch && n.Task.Decision != "approve"
		if !branch && n.Else != "" || needsElse && n.Else == "" {
			return &Issue{Node: id, Input: "else"}
		}
		for port, to := range map[string]string{"next": n.Next, "else": n.Else} {
			if to == "" {
				continue
			}
			if _, ok := g.Nodes[to]; !ok {
				return &Issue{Node: id, Input: port}
			}
			edges[id] = append(edges[id], to)
			incoming[to]++
		}
	}
	if _, ok := g.Nodes[g.Start]; !ok || incoming[g.Start] != 0 {
		return &Issue{Node: owner, Input: "start"}
	}
	frames := map[string]Frame{g.Start: f}
	queue := []string{g.Start}
	hasEnd := false
	for i := 0; i < len(queue); i++ {
		id := queue[i]
		current := frames[id]
		n := g.Nodes[id]
		if field := n.validate(c, children, current, id); field != "" {
			return &Issue{Node: id, Input: field}
		}
		if n.Body != nil {
			iteration, err := n.iteration(current, 0, true)
			if err != nil {
				return &Issue{Node: id, Input: "items"}
			}
			if err := n.Body.validate(c, children, iteration, id, root); err != nil {
				return err
			}
		}
		for _, branch := range n.Branches {
			if err := branch.validate(c, children, maps.Clone(current), id, root); err != nil {
				return err
			}
		}
		if n.Kind == "end" || n.Kind == "parallel" && n.Next == "" {
			kind := ""
			if !n.Result.empty() {
				out, err := n.Result.resolve(current, "", true)
				if err != nil || owner != "" {
					return &Issue{Node: id, Input: "result"}
				}
				kind = out.Kind
			}
			if owner == "" {
				if hasEnd && root.ResultKind != kind {
					return &Issue{Node: id, Input: "result"}
				}
				root.ResultKind = kind
				hasEnd = true
			}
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
	if len(queue) != len(g.Nodes) {
		return &Issue{Node: owner, Input: "unreachable_or_cycle"}
	}
	return nil
}

// A contextual call projects only bindings declared by a matching process.
// An explicit mapping remains the contract for object-scoped subprocesses.
func (p Plan) canForward(child Plan) bool {
	if p.Object != child.Object || p.Scope != child.Scope || child.Trigger.Pipeline && !p.Trigger.Pipeline {
		return false
	}
	for key, param := range child.Parameters {
		source, ok := p.Parameters[key]
		if ok && source.Kind != param.Kind || param.Required && !source.Required {
			return false
		}
	}
	return true
}

func (d Definition) InitialFrame() Frame {
	f := Frame{}
	f.Put("context.actor", "uuid", nil)
	if d.Scope == "record" {
		f.Put("context.id", "uuid", nil)
		f.Put("context.version", "integer", nil)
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

func (n Node) validate(c *metadata.Catalog, children map[string]Plan, f Frame, id string) string {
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
	if n.Kind != "form" && n.Kind != "approval" && len(n.Form) != 0 {
		return "form"
	}
	if n.Task != (Task{}) {
		if _, err := n.Task.Render(f, nil); err != nil {
			return "task"
		}
		if _, err := n.Task.TaskValues(f, nil); err != nil {
			return "task"
		}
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
		return n.declareRead(c, f, id)
	case "condition":
		if n.Condition != nil {
			if _, err := n.Condition.compare(f, true); err != nil {
				return "condition"
			}
		} else if !f.accepts(n.Test, "boolean") {
			return "test"
		}
	case "call", "foreach":
		if n.Kind == "foreach" {
			if n.Body != nil {
				return ""
			}
			var err error
			f, err = n.iteration(f, 0, true)
			if err != nil {
				return "items"
			}
		}
		child, ok := children[n.Process]
		if !ok || n.Mode != "context" && child.Scope != "object" {
			return "process"
		}
		for key, b := range n.With {
			p, ok := child.Parameters[key]
			if !ok || !f.accepts(b, p.Kind) {
				return "with." + key
			}
		}
		for key, p := range child.Parameters {
			if _, ok := n.With[key]; n.Mode != "context" && p.Required && !ok {
				return "with." + key
			}
		}
		if n.Kind == "call" && child.ResultKind != "" {
			f.Put(id+".result", child.ResultKind, nil)
		}
	case "http":
		if n.DirectHTTP() {
			if n.HTTP.Origin == "" {
				return "http.origin"
			}
			if _, err := n.HTTP.Address(f, true); err != nil {
				return "http.url"
			}
			if _, err := resolveEntries(n.HTTP.HeaderEntries, f, true, true); err != nil {
				return "http.headerEntries"
			}
			if _, err := resolveEntries(n.HTTP.BodyEntries, f, false, true); err != nil {
				return "http.bodyEntries"
			}
		} else if n.Destination == "" {
			return "destination"
		}
		if n.HTTP != nil {
			if n.HTTP.BodyMode == "raw" {
				if _, err := n.HTTP.renderBody(f); err != nil {
					return "http.rawBody"
				}
			}
			if !n.HTTP.Body.empty() && !f.accepts(n.HTTP.Body, "json") {
				return "http.body"
			}
			if _, err := n.HTTP.headers(f, true); err != nil {
				return "http.headers"
			}
		}
		for key, b := range n.With {
			if !ValidName(key) || !f.accepts(b, "") {
				return "with." + key
			}
		}
		if n.DirectHTTP() {
			(HTTPResponse{}).Bind(f, id)
		}
	case "wait":
		if n.Seconds < 1 {
			return "seconds"
		}
	case "approval", "form":
		if n.Delivery == "inline" && !n.Assignee.empty() && n.Assignee.Ref != "context.actor" || n.Delivery != "inline" && !f.accepts(n.Assignee, "uuid") {
			return "assignee"
		}
		if n.Kind == "form" && len(n.Form) == 0 || !n.Form.validTargets(c) {
			return "form"
		}
		n.Form.declare(f, id)
		if n.Kind == "approval" {
			// RespondWorkflow validates the signed-in assignee's answer
			// and binds it into the frame before resuming either branch.
			f.Put(id+".approved", "boolean", nil)
			f.Put(id+".comment", "text", nil)
		}
	case "end", "parallel":
	default:
		return "kind"
	}
	return ""
}
