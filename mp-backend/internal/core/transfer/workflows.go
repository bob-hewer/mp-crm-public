package transfer

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"image/color"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/utils/jsonutil"
)

// v1 uses immutable UUIDs for hooks, independent of editable workflow names.
func workflowKey(id string) string { return "wf" + strings.ReplaceAll(id, "-", "") }

type RestoredWorkflow struct {
	Key      string
	Draft    workflows.Definition
	Versions []workflows.Definition
	Active   bool
}

type oldVersion struct {
	id      string
	created time.Time
	source  map[string]any
}
type oldWorkflow struct {
	draft     map[string]any
	name, pin string
	active    bool
	versions  []oldVersion
}
type workflowActions struct {
	documents   map[string]map[string]any
	used        map[string]bool
	children    map[string]RestoredWorkflow
	workflowID  string
	parent      string
	depth       int
	stageFields map[string]string
}

// The portable schema and the supplemental rows both describe the editable
// state. Never select one silently if the two parts of the archive disagree.
func ConvertWorkflows(sections map[string][]byte) ([]RestoredWorkflow, error) {
	bad := SectionError("legacy_workflow")
	byID := map[string]*oldWorkflow{}
	actions := workflowActions{documents: map[string]map[string]any{}, used: map[string]bool{}, children: map[string]RestoredWorkflow{}, stageFields: map[string]string{}}
	for key, raw := range sections {
		kind, id, _ := strings.Cut(key, ":")
		if kind == "pipeline" {
			owner, err := readPipeline(id, raw)
			if err != nil {
				return nil, err
			}
			actions.stageFields[id] = owner.Config.Status
		}
		if kind != "workflowDraft" && kind != "workflowAction" {
			continue
		}
		doc, err := jsonutil.ParseObject(raw)
		if err != nil || !records.ValidID(id) || doc["id"] != id {
			return nil, bad
		}
		if kind == "workflowAction" {
			if !entityKeys(doc, "id", "definition") || property(doc, "definition") == nil {
				return nil, bad
			}
			actions.documents[id] = property(doc, "definition")
		} else {
			if !entityKeys(doc, "id", "name", "draft") || property(doc, "draft") == nil || stringValue(doc, "name") == "" {
				return nil, bad
			}
			byID[id] = &oldWorkflow{draft: property(doc, "draft"), name: stringValue(doc, "name")}
		}
	}
	rows, err := sectionRows(sections, "workflows")
	if err != nil {
		return nil, bad
	}
	for token, raw := range rows {
		table, _, _ := strings.Cut(token, "/")
		row, _ := raw.(map[string]any)
		if !matchesRow(table, token, row) {
			return nil, bad
		}
		id := stringValue(row, "id")
		field := "definition_json"
		if table == "mp_workflow" {
			field = "draft_json"
		}
		data := []byte(stringValue(row, field))
		doc, err := jsonutil.ParseObject(data)
		if err != nil || len(data) > workflows.MaxBytes {
			return nil, bad
		}
		switch table {
		case "mp_workflow":
			name := stringValue(row, "name")
			active, ok := row["active"].(bool)
			pin := stringValue(row, "published_version_id")
			if !ok || name == "" || active && pin == "" || row["published_version_id"] != nil && !records.ValidID(pin) {
				return nil, bad
			}
			w := byID[id]
			if w == nil {
				w = &oldWorkflow{}
				byID[id] = w
			}
			if w.draft != nil && (w.name != name || !bytes.Equal(entityJSON(w.draft), entityJSON(doc))) {
				return nil, bad
			}
			w.name, w.draft, w.active, w.pin = name, doc, active, pin
		case "mp_workflow_action":
			if prior := actions.documents[id]; prior != nil && !bytes.Equal(entityJSON(prior), entityJSON(doc)) {
				return nil, bad
			}
			actions.documents[id] = doc
		case "mp_workflow_version":
			parent := stringValue(row, "workflow_id")
			created, err := time.Parse(time.RFC3339Nano, stringValue(row, "created_at"))
			digest := sha256.Sum256(data)
			if !records.ValidID(parent) || err != nil || row["checksum"] != hex.EncodeToString(digest[:]) {
				return nil, bad
			}
			w := byID[parent]
			if w == nil {
				w = &oldWorkflow{}
				byID[parent] = w
			}
			w.versions = append(w.versions, oldVersion{id, created, doc})
		default:
			return nil, bad
		}
	}
	result := map[string]RestoredWorkflow{}
	for _, id := range slices.Sorted(maps.Keys(byID)) {
		w := byID[id]
		if w.draft == nil || w.pin != "" && !slices.ContainsFunc(w.versions, func(v oldVersion) bool { return v.id == w.pin }) {
			return nil, bad
		}
		if _, ok := w.draft["name"]; !ok {
			w.draft["name"] = w.name
		}
		actions.workflowID, actions.parent = id, workflowKey(id)
		draft, err := actions.definition(w.draft, false)
		if err != nil {
			return nil, bad
		}
		draft.Label = w.name
		out := RestoredWorkflow{Key: workflowKey(id), Draft: draft, Active: w.active}
		// The native publisher activates the last revision. Restore the pinned
		// revision last, even if an older revision had been selected in v1.
		slices.SortFunc(w.versions, func(a, b oldVersion) int {
			if a.id == b.id {
				return 0
			}
			if a.id == w.pin {
				return 1
			}
			if b.id == w.pin {
				return -1
			}
			return cmp.Or(a.created.Compare(b.created), cmp.Compare(a.id, b.id))
		})
		for _, v := range w.versions {
			definition, err := actions.definition(v.source, true)
			if err != nil {
				return nil, bad
			}
			out.Versions = append(out.Versions, definition)
		}
		if _, dup := result[out.Key]; dup {
			return nil, bad
		}
		result[out.Key] = out
	}
	for id, action := range actions.documents {
		if actions.used[id] {
			continue
		}
		// v1 allowed saving an action before attaching it to a workflow.
		// Use a disjoint namespace so neither an identical workflow UUID nor
		// a mutable action key can redirect a pipeline hook or subprocess.
		key := "action" + strings.ReplaceAll(id, "-", "")
		d := workflows.Definition{Label: stringValue(action, "label"), Nodes: map[string]workflows.Node{}}
		if convertAction(&d, action) != nil || d.ValidateDraft() != nil {
			return nil, bad
		}
		result[key] = RestoredWorkflow{Key: key, Draft: d}
	}
	maps.Copy(result, actions.children)
	// Publication binds calls to an already published child revision.
	var ordered []RestoredWorkflow
	visiting := map[string]bool{}
	var visit func(string) error
	visit = func(key string) error {
		w, ok := result[key]
		if !ok || visiting[key] {
			return bad
		}
		if w.Key == "" {
			return nil
		}
		visiting[key] = true
		for _, version := range w.Versions {
			for _, name := range slices.Sorted(maps.Keys(version.Nodes)) {
				if child := version.Nodes[name].Process; child != "" {
					if !result[child].Active || visit(child) != nil {
						return bad
					}
				}
			}
		}
		ordered = append(ordered, w)
		visiting[key] = false
		w.Key = ""
		result[key] = w
		return nil
	}
	for _, key := range slices.Sorted(maps.Keys(result)) {
		if err := visit(key); err != nil {
			return nil, bad
		}
	}
	return ordered, nil
}

type oldStep struct {
	ID       string             `json:"id"`
	Kind     string             `json:"kind"`
	Label    string             `json:"label"`
	Position map[string]float64 `json:"position"`
	Config   json.RawMessage    `json:"config"`
	Body     json.RawMessage    `json:"body"`
}
type oldGraph struct {
	Steps []oldStep `json:"nodes"`
	Edges []struct {
		Source string `json:"source"`
		Target string `json:"target"`
		Port   string `json:"port"`
	} `json:"edges"`
}

func (a workflowActions) definition(doc map[string]any, published bool) (workflows.Definition, error) {
	bad := SectionError("legacy_workflow")
	d := workflows.Definition{Label: stringValue(doc, "name"), Nodes: map[string]workflows.Node{}}
	if !entityKeys(doc, "format_version", "name", "trigger", "graph") || doc["format_version"] != nil && doc["format_version"] != json.Number("1") || d.Label == "" {
		return d, bad
	}
	if err := a.trigger(&d, property(doc, "trigger"), published); err != nil {
		return d, bad
	}
	var graph oldGraph
	if jsonv2.Unmarshal(entityJSON(doc["graph"]), &graph, jsonv2.RejectUnknownMembers(true)) != nil || len(graph.Steps) > workflows.MaxNodes+1 {
		return d, bad
	}
	names := map[string]string{}
	trigger := ""
	for i, node := range graph.Steps {
		if node.ID == "" || names[node.ID] != "" || (node.Body != nil && string(node.Body) != "null") != (node.Kind == "foreach") {
			return d, bad
		}
		// v1 permits dashes, underscores and uppercase initials in step IDs.
		name := node.ID
		if !workflows.ValidName(name) || slices.Contains([]string{"context", "input", "loop"}, name) {
			name = "step" + strconv.Itoa(i+1)
			for slices.ContainsFunc(graph.Steps, func(s oldStep) bool { return s.ID == name }) {
				name += "x"
			}
		}
		names[node.ID] = name
		if node.Kind == "trigger" {
			if trigger != "" {
				return d, bad
			}
			trigger = node.ID
		}
	}
	if trigger == "" && (published || len(graph.Steps) != 0) {
		return d, bad
	}
	bindings := stepBindings{names: names, fields: map[string][]string{}, child: a.depth > 0, source: names[trigger]}
	reverse := map[string]bool{}
	for _, node := range graph.Steps {
		cfg := map[string]any{}
		if node.Config != nil {
			var err error
			if cfg, err = jsonutil.ParseObject(node.Config); err != nil {
				return d, bad
			}
		}
		if node.ID == trigger {
			if len(cfg) != 0 {
				return d, bad
			}
			continue
		}
		var n workflows.Node
		var err error
		if node.Kind == "foreach" {
			n, err = a.child(d, node, cfg, bindings, published)
		} else {
			n, err = a.convertStep(node.Kind, cfg, bindings)
		}
		if err != nil {
			return d, bad
		}
		if node.Kind == "condition" {
			if flag, ok := cfg["right"].(bool); ok {
				reverse[names[node.ID]] = flag != (cfg["operator"] == "equals")
			}
		}
		d.Nodes[names[node.ID]] = n
	}
	for _, edge := range graph.Edges {
		target := names[edge.Target]
		if edge.Target == trigger || target == "" {
			return d, bad
		}
		from := names[edge.Source]
		normal := edge.Port == "" || edge.Port == "next"
		if edge.Source == trigger {
			if d.Start != "" || !normal {
				return d, bad
			}
			d.Start = target
			continue
		}
		n, ok := d.Nodes[from]
		if !ok || n.Kind == "end" {
			return d, bad
		}
		port := edge.Port
		if reverse[from] {
			switch port {
			case "true":
				port = "false"
			case "false":
				port = "true"
			}
		}
		switch {
		case n.Kind == "condition" && port == "false" && n.Else == "":
			n.Else = target
		case n.Kind == "condition" && port == "true" && n.Next == "", n.Kind != "condition" && normal && n.Next == "":
			n.Next = target
		default:
			return d, bad
		}
		d.Nodes[from] = n
	}
	if len(bindings.fields[bindings.source]) > 0 {
		id := "context.id"
		if bindings.child {
			id = "input.parentId"
		}
		d.Nodes[bindings.source] = workflows.Node{Kind: "read", Object: d.Object, ID: workflows.Binding{Ref: id}, Next: d.Start}
		d.Start = bindings.source
	}
	for name, fields := range bindings.fields {
		read := d.Nodes[name]
		if read.Kind != "read" {
			return d, bad
		}
		slices.Sort(fields)
		read.Fields = slices.Compact(fields)
		d.Nodes[name] = read
	}
	addVersionReads(&d)
	if published {
		// End of an unconnected output returned successfully in v1. The native
		// graph needs an explicit terminal step on each such path.
		end := "finish"
		for d.Nodes[end].Kind != "" {
			end += "x"
		}
		terminal := func() string { d.Nodes[end] = workflows.Node{Kind: "end"}; return end }
		if len(d.Nodes) == 0 {
			d.Start = terminal()
		}
		for key, node := range d.Nodes {
			if node.Kind != "end" && node.Next == "" {
				node.Next = terminal()
			}
			if node.Kind == "condition" && node.Else == "" {
				node.Else = terminal()
			}
			d.Nodes[key] = node
		}
	}
	// Before v1 branches, approval always yielded an "approved" output
	// and continued to the next node regardless of the answer.
	for key, node := range d.Nodes {
		if node.Kind == "approval" {
			node.Else = node.Next
			d.Nodes[key] = node
		}
	}
	return d, d.ValidateDraft()
}

func (a workflowActions) trigger(d *workflows.Definition, t map[string]any, published bool) error {
	bad := SectionError("legacy_workflow")
	cfg := property(t, "config")
	if !entityKeys(t, "kind", "object_key", "config") || t["config"] != nil && cfg == nil {
		return bad
	}
	if cfg == nil {
		cfg = map[string]any{}
	}
	d.Object = DestinationObject(stringValue(t, "object_key"))
	d.Scope = "record"
	if cfg["publisherId"] != nil && !records.ValidID(stringValue(cfg, "publisherId")) {
		return bad
	}
	if _, ok := cfg["enabled"].(bool); !ok && cfg["enabled"] != nil {
		return bad
	}
	// Authentication-dependent triggers must never inherit the importing
	// administrator's identity. Only actor-driven triggers can be rebound.
	switch kind := stringValue(t, "kind"); kind {
	case "create", "update", "restore", "delete", "pipeline_transition":
		if !entityKeys(cfg, "enabled", "publisherId", "event") {
			return bad
		}
		if cfg["event"] != nil {
			event := property(cfg, "event")
			if event == nil || !entityKeys(event, "fields", "filters", "field_mode", "relation_id", "relation_key", "target_key") || event["relation_id"] != nil || event["relation_key"] != nil || event["target_key"] != nil {
				return bad
			}
			for _, k := range []string{"fields", "filters"} {
				if list, ok := event[k].([]any); event[k] != nil && (!ok || len(list) > 0) {
					return bad
				}
			}
		}
		if kind == "pipeline_transition" {
			d.Trigger.Pipeline = true
		} else {
			d.Trigger.Events = []string{kind}
		}
	case "action":
		if !entityKeys(cfg, "enabled", "publisherId", "actionId", "action") {
			return bad
		}
		// v1 configured_action overlays the current catalogue on the published
		// graph too. Its frozen snapshot may still expose a now API-only action.
		id := a.workflowID
		if cfg["actionId"] != nil {
			id = stringValue(cfg, "actionId")
			if !records.ValidID(id) || a.documents[id] == nil {
				return bad
			}
		}
		if action := a.documents[id]; action != nil {
			a.used[id] = true
			return convertAction(d, action)
		}
		action := property(cfg, "action")
		if action == nil {
			if published || cfg["action"] != nil {
				return bad
			}
			d.Placements = []string{"button"}
			return nil
		}
		// v1 publication required embedded actions to match their trigger.
		// Only a separate catalogue entry could subsequently change the object.
		if published && stringValue(action, "object_key") != stringValue(t, "object_key") {
			return bad
		}
		return convertAction(d, action)
	case "subworkflow":
		if !entityKeys(cfg, "enabled", "publisherId", "inputs") {
			return bad
		}
		d.Scope = "object"
		inputs, ok := cfg["inputs"].([]any)
		if cfg["inputs"] != nil && !ok {
			return bad
		}
		d.Parameters = workflows.Parameters{}
		for _, input := range inputs {
			field, _ := input.(map[string]any)
			name := stringValue(field, "name")
			kind := stringValue(field, "kind")
			if !entityKeys(field, "kind", "name", "objectKey") || field["objectKey"] != nil || d.Parameters[name].Kind != "" {
				return bad
			}
			switch kind {
			case "short_text":
				kind = "text"
			case "":
				kind = "json"
			case "json", "integer", "boolean":
			default:
				return bad
			}
			d.Parameters[name] = workflows.Parameter{Kind: kind, Required: true}
		}
	case "":
		if published || len(cfg) != 0 {
			return bad
		}
		d.Scope = ""
	default:
		return bad
	}
	return nil
}

var (
	legacyActionKey     = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)
	legacyActionSurface = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
)

func actionRGB(value string) (color.RGBA, bool) {
	if len(value) != 7 || value[0] != '#' {
		return color.RGBA{}, false
	}
	rgb, err := strconv.ParseUint(value[1:], 16, 24)
	return color.RGBA{R: uint8(rgb >> 16), G: uint8(rgb >> 8), B: uint8(rgb), A: 255}, err == nil
}

// v1 AppearancePicker saved #RRGGBB, even for the default blue button.
// Retain the family of every standard swatch, folding families absent from
// workflow buttons into the closest supported tone. Palette.Index selects
// the nearest swatch for a custom RGB value. The UI chooses the theme shade.
var actionSwatches, actionTones = func() (color.Palette, []string) {
	var swatches color.Palette
	var tones []string
	add := func(tone string, values ...string) {
		for _, value := range values {
			rgb, _ := actionRGB(value)
			swatches = append(swatches, rgb)
			tones = append(tones, tone)
		}
	}
	aliases := map[string]string{
		"yellow": "orange", "lime": "green", "cyan": "teal", "sky": "blue", "indigo": "blue", "zinc": "slate",
	}
	for _, column := range fieldtypes.LegacyAccentColumns() {
		add(cmp.Or(aliases[column.Palette], column.Palette), column.Base, column.Light, column.Pale, column.Dark)
	}
	// Native button tones with no dedicated column in the v1 picker.
	add("pink", "#ec4899")
	add("slate", "#64748b", "#ffffff")
	return swatches, tones
}()

func actionSurfaceScope(surface string) string {
	switch surface {
	case "list", "kanban", "calendar":
		return "object"
	case "compact", "modal":
		return "record"
	case "bulk":
		return "selection"
	}
	return surface
}

// v1 upgraded individual surfaces into a single position. Even an explicit
// position did not bypass validation of the superseded placements.
func legacyActionPosition(raw any, scope string) (int, error) {
	bad := SectionError("legacy_workflow")
	placements, ok := raw.([]any)
	if !ok || len(placements) > 32 {
		return 0, bad
	}
	seen := map[string]bool{}
	position, matched := 10, false
	for i, item := range placements {
		placement, _ := item.(map[string]any)
		surface := stringValue(placement, "surface")
		if !entityKeys(placement, "surface", "position") || !legacyActionSurface.MatchString(surface) || seen[surface] {
			return 0, bad
		}
		seen[surface] = true
		value := 10
		if raw, exists := placement["position"]; exists {
			number, _ := raw.(json.Number)
			n, err := number.Int64()
			if err != nil || n < -100 || n > 100 {
				return 0, bad
			}
			value = int(n)
		}
		inScope := actionSurfaceScope(surface) == scope
		if !matched && (i == 0 || inScope) {
			position, matched = value, inScope
		}
	}
	return position, nil
}

func convertAction(d *workflows.Definition, data map[string]any) error {
	bad := SectionError("legacy_workflow")
	data = maps.Clone(data)
	delete(data, "grouped") // v1 delegated grouping to the responsive UI.
	for _, value := range data {
		if value == nil {
			return bad
		}
	}
	if _, exists := data["target"]; exists {
		scope := map[string]string{"entity": "object", "record": "record", "selection": "selection"}[stringValue(data, "target")]
		if scope == "" || data["scope"] != nil && data["scope"] != scope {
			return bad
		}
		data["scope"] = scope
		delete(data, "target")
	}
	if placements, exists := data["placements"]; exists {
		position, err := legacyActionPosition(placements, cmp.Or(stringValue(data, "scope"), "record"))
		if err != nil {
			return bad
		}
		if data["position"] == nil {
			data["position"] = position
		}
		delete(data, "placements")
	}
	var action struct {
		Key      string `json:"key"`
		Label    string `json:"label"`
		Object   string `json:"object_key"`
		Mode     string `json:"mode"`
		Scope    string `json:"scope"`
		Icon     string `json:"icon"`
		IconOnly bool   `json:"icon_only"`
		Color    string `json:"color"`
		Variant  string `json:"variant"`
		Position int    `json:"position"`
	}
	action.Scope, action.Mode, action.Position, action.Icon, action.Variant = "record", "button_api", 10, "bolt", "outline"
	if jsonv2.Unmarshal(entityJSON(data), &action, jsonv2.RejectUnknownMembers(true)) != nil ||
		!metadata.ValidObjectKey(action.Object) || strings.TrimSpace(action.Label) == "" || !legacyActionKey.MatchString(action.Key) ||
		action.Scope == "" || action.Variant == "" {
		return bad
	}
	if action.Color == "primary" {
		action.Color = ""
	} else if rgb, ok := actionRGB(action.Color); ok {
		action.Color = actionTones[actionSwatches.Index(rgb)]
	}
	d.Object, d.Scope = DestinationObject(action.Object), action.Scope
	d.Button = workflows.Button{Label: action.Label, Icon: action.Icon, IconOnly: action.IconOnly, Color: action.Color, Variant: action.Variant, Position: action.Position}
	switch action.Mode {
	case "api", "button":
		d.Placements = []string{action.Mode}
	case "button_api":
		d.Placements = []string{"button", "api"}
	default:
		return bad
	}
	return nil
}

func (a workflowActions) convertStep(kind string, cfg map[string]any, bindings stepBindings) (workflows.Node, error) {
	bad := SectionError("legacy_workflow")
	n := workflows.Node{Kind: kind}
	switch kind {
	case "end":
		if len(cfg) != 0 {
			return n, bad
		}
	case "approval":
		if !entityKeys(cfg, "assigneeId", "title", "description", "delivery", "fields", "approvalChoices") || cfg["delivery"] != nil && cfg["delivery"] != "task" {
			return n, bad
		}
		if fields, ok := cfg["fields"].([]any); cfg["fields"] != nil && (!ok || len(fields) != 0) {
			return n, bad
		}
		n.Task.Title, n.Task.Description = stringValue(cfg, "title"), stringValue(cfg, "description")
		if n.Task.Title == "" || cfg["description"] != nil && stringValue(cfg, "description") != cfg["description"] {
			return n, bad
		}
		if cfg["assigneeId"] == nil {
			n.Assignee.Ref = "context.actor"
		} else {
			var err error
			n.Assignee, err = stepValue(cfg["assigneeId"], bindings)
			if err != nil {
				return n, bad
			}
			if strings.HasPrefix(n.Assignee.Ref, bindings.source+".") {
				n.Assignee.Ref += ".id"
			}
		}
		if cfg["approvalChoices"] != nil {
			choices, ok := cfg["approvalChoices"].([]any)
			if !ok || len(choices) != 0 && len(choices) != 2 {
				return n, bad
			}
			seen := map[bool]bool{}
			for _, raw := range choices {
				row, _ := raw.(map[string]any)
				approve, ok := row["approved"].(bool)
				if !ok || seen[approve] || !entityKeys(row, "approved", "label") {
					return n, bad
				}
				seen[approve] = true
				if approve {
					n.Task.Approve = stringValue(row, "label")
				} else {
					n.Task.Reject = stringValue(row, "label")
				}
			}
		}
	case "create", "read", "update", "delete":
		if !entityKeys(cfg, "objectKey", "recordId", "expectedVersion", "values", "timeZone") || cfg["timeZone"] != nil && cfg["timeZone"] != "UTC" {
			return n, bad
		}
		if cfg["objectKey"] != nil && !metadata.ValidObjectKey(stringValue(cfg, "objectKey")) {
			return n, bad
		}
		cmd := workflows.Command{Op: kind, Object: DestinationObject(stringValue(cfg, "objectKey"))}
		var err error
		if cfg["recordId"] != nil {
			if cmd.ID, err = stepValue(cfg["recordId"], bindings); err != nil {
				return n, bad
			}
		}
		if cfg["expectedVersion"] != nil {
			if cmd.Version, err = stepValue(cfg["expectedVersion"], bindings); err != nil {
				return n, bad
			}
		}
		if cfg["values"] != nil {
			values := property(cfg, "values")
			if values == nil {
				return n, bad
			}
			cmd.Values = workflows.Bindings{}
			for key, item := range values {
				if cmd.Values[key], err = stepValue(item, bindings); err != nil {
					return n, bad
				}
			}
		}
		// In v1 a record update could be a guarded stage change. Native
		// workflows must explicitly invoke the pipeline transition contract.
		if field := a.stageFields[cmd.Object]; field != "" && kind == "update" {
			if stage, ok := cmd.Values[field]; ok {
				if len(stage.Literal) == 0 || json.Unmarshal(stage.Literal, &cmd.To) != nil || cmd.To == "" {
					return n, bad
				}
				cmd.Op = "transition"
				delete(cmd.Values, field)
			}
		}
		if kind == "read" {
			if len(cmd.Values) != 0 || cfg["expectedVersion"] != nil {
				return n, bad
			}
			n.Object, n.ID = cmd.Object, cmd.ID
		} else {
			n.Kind = "command"
			n.Commands = []workflows.Command{cmd}
		}
	case "call":
		if !entityKeys(cfg, "mode", "workflowId", "inputs") || cfg["mode"] != "inputs" || !records.ValidID(stringValue(cfg, "workflowId")) {
			return n, bad
		}
		n.Process = workflowKey(stringValue(cfg, "workflowId"))
		n.With = workflows.Bindings{}
		inputs, ok := cfg["inputs"].([]any)
		if cfg["inputs"] != nil && !ok {
			return n, bad
		}
		for _, value := range inputs {
			row, _ := value.(map[string]any)
			key := stringValue(row, "key")
			_, dup := n.With[key]
			if !entityKeys(row, "key", "value") || len(row) != 2 || dup || !workflows.ValidName(key) {
				return n, bad
			}
			binding, err := stepValue(row["value"], bindings)
			if err != nil {
				return n, bad
			}
			n.With[key] = binding
		}
	case "condition":
		op := map[string]string{"equals": "=", "not_equals": "!=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[stringValue(cfg, "operator")]
		if !entityKeys(cfg, "left", "operator", "right") || op == "" {
			return n, bad
		}
		if _, ok := cfg["right"].(bool); ok && (op == "=" || op == "!=") {
			var err error
			n.Test, err = stepValue(cfg["left"], bindings)
			return n, err
		}
		var operands []string
		for _, key := range []string{"left", "right"} {
			value, err := stepValue(cfg[key], bindings)
			if err != nil {
				return n, bad
			}
			if value.Ref != "" {
				operands = append(operands, "{"+value.Ref+"}")
				continue
			}
			switch cfg[key].(type) {
			case json.Number, string, bool:
				operands = append(operands, string(value.Literal))
			default:
				return n, bad
			}
		}
		n.Test.Expression = operands[0] + " " + op + " " + operands[1]
	default:
		return n, bad
	}
	return n, nil
}

func stepValue(value any, bindings stepBindings) (workflows.Binding, error) {
	bad := SectionError("legacy_workflow")
	source, ok := value.(map[string]any)
	if ok && (source["$ref"] != nil || source["$expr"] != nil) && len(source) == 1 {
		ref := stringValue(source, "$ref")
		if source["$expr"] != nil {
			ref = strings.TrimSpace(stringValue(source, "$expr"))
			if strings.ContainsAny(ref, " +-*/=()'\"") {
				parser := expressionParser{reference: func(path string) (string, bool) {
					value, err := stepValue(map[string]any{"$ref": path}, bindings)
					return value.Ref, err == nil
				}}
				expression, ok := parser.convert(ref)
				if !ok {
					return workflows.Binding{}, bad
				}
				return workflows.Binding{Expression: expression}, nil
			}
		}
		if ref == "" {
			return workflows.Binding{}, bad
		}
		switch ref {
		case "input.record.id", "input.recordId", "trigger.id", "trigger.recordId":
			if bindings.child {
				ref = "input.parentId"
			} else {
				ref = "context.id"
			}
		case "item", "currentRecord.id":
			if !bindings.child {
				return workflows.Binding{}, bad
			}
			ref = "input.item"
		case "input.recordIds":
			ref = "context.ids"
		default:
			parts := strings.Split(ref, ".")
			switch {
			case len(parts) == 2 && parts[0] == "trigger" && metadata.ValidResourceKey(parts[1]):
				bindings.fields[bindings.source] = append(bindings.fields[bindings.source], parts[1])
				ref = bindings.source + "." + parts[1]
			case len(parts) == 2 && parts[0] == "input" && workflows.ValidName(parts[1]):
			case len(parts) == 4 && parts[0] == "steps" && bindings.names[parts[1]] != "" && parts[2] == "values" && metadata.ValidResourceKey(parts[3]):
				name := bindings.names[parts[1]]
				bindings.fields[name] = append(bindings.fields[name], parts[3])
				ref = name + "." + parts[3]
			case len(parts) == 3 && parts[0] == "steps" && bindings.names[parts[1]] != "" && workflows.ValidName(parts[2]):
				ref = bindings.names[parts[1]] + "." + parts[2]
			default:
				return workflows.Binding{}, bad
			}
		}
		return workflows.Binding{Ref: ref}, nil
	}
	if !literalValue(value) {
		return workflows.Binding{}, bad
	}
	return workflows.Binding{Literal: entityJSON(value)}, nil
}

// v1 recursively resolves special values. Treating an untranslated mapping
// as an ordinary JSON literal would write an entirely different value.
func literalValue(value any) bool {
	switch v := value.(type) {
	case map[string]any:
		for key, item := range v {
			if strings.HasPrefix(key, "$") || !literalValue(item) {
				return false
			}
		}
	case []any:
		for _, item := range v {
			if !literalValue(item) {
				return false
			}
		}
	}
	return true
}

type stepBindings struct {
	names  map[string]string
	fields map[string][]string
	child  bool
	source string
}

// V1 fetched the current version immediately before a patch when no expected
// version was supplied. Keep the explicit version guard on native commands.
func addVersionReads(d *workflows.Definition) {
	for _, key := range slices.Sorted(maps.Keys(d.Nodes)) {
		n := d.Nodes[key]
		if len(n.Commands) != 1 {
			continue
		}
		cmd := &n.Commands[0]
		if cmd.Op == "create" || cmd.Version.Ref != "" || cmd.Version.Literal != nil || cmd.Version.Expression != "" {
			continue
		}
		name := freeNode(d.Nodes, "revision")
		cmd.Version.Ref = name + ".version"
		if d.Start == key {
			d.Start = name
		}
		for id, other := range d.Nodes {
			if other.Next == key {
				other.Next = name
			}
			if other.Else == key {
				other.Else = name
			}
			d.Nodes[id] = other
		}
		d.Nodes[name] = workflows.Node{Kind: "read", ID: cmd.ID, Object: cmd.Object, Next: key}
	}
}
func freeNode(nodes map[string]workflows.Node, prefix string) string {
	for i := 1; ; i++ {
		name := prefix + strconv.Itoa(i)
		if nodes[name].Kind == "" {
			return name
		}
	}
}

// A v1 foreach embeds a graph. Native loops invoke a pinned child with
// explicit input bindings. Derive a stable per-body identity so an edited
// draft cannot change a previously published loop.
func (a workflowActions) child(parent workflows.Definition, node oldStep, cfg map[string]any, bindings stepBindings, published bool) (workflows.Node, error) {
	bad := SectionError("legacy_workflow")
	var n workflows.Node
	if a.depth+1 >= workflows.MaxDepth || !entityKeys(cfg, "items") {
		return n, bad
	}
	body, err := jsonutil.ParseObject(node.Body)
	if err != nil {
		return n, bad
	}
	items, err := stepValue(cfg["items"], bindings)
	if err != nil || items.Ref == "" {
		return n, bad
	}
	if items.Ref != "context.ids" {
		items.Ref += ".ids"
	}
	label := node.Label
	if label == "" {
		label = parent.Label
	}
	sum := sha256.Sum256(entityJSON([]any{a.parent, node.ID, body}))
	key := "loop" + hex.EncodeToString(sum[:16])
	a.parent, a.depth = key, a.depth+1
	child, err := a.definition(map[string]any{"name": label, "trigger": map[string]any{"kind": "subworkflow", "object_key": parent.Object}, "graph": body}, published)
	if err != nil {
		return n, bad
	}
	child.Parameters = workflows.Parameters{"item": {Kind: "uuid", Required: true}, "parentId": {Kind: "uuid", Required: true}}
	n = workflows.Node{Kind: "foreach", Process: key, Limit: workflows.MaxIterations, Items: items, With: workflows.Bindings{"item": {Ref: "loop.item"}, "parentId": {Ref: "context.id"}}}
	if bindings.child {
		n.With["parentId"] = workflows.Binding{Ref: "input.parentId"}
	}
	plan := a.children[key]
	if plan.Key == "" {
		plan = RestoredWorkflow{Key: key, Draft: child}
	}
	if published {
		plan.Active = true
		plan.Versions = []workflows.Definition{child}
	}
	a.children[key] = plan
	return n, nil
}
