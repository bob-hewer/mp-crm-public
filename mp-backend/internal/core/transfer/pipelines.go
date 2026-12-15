package transfer

import (
	"cmp"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"maps"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// V1 stores a graph by UUID separately from the entity. The current model
// owns one graph per object, with stable enum keys as stage identities.
type pipelineOwner struct {
	Object string `json:"objectKey"`
	Config struct {
		Status   string        `json:"statusField"`
		Model    string        `json:"pipelineField"`
		Entered  string        `json:"enteredAtField"`
		Duration string        `json:"durationField"`
		Models   []oldPipeline `json:"pipelines"`
	} `json:"configuration"`
}

type pipelineRequirements struct {
	Required   []string          `json:"requiredFields"`
	Conditions []json.RawMessage `json:"conditions"`
	Hooks      []string          `json:"workflowIds"`
	Effects    []json.RawMessage `json:"effects"`
}

type oldStage struct {
	pipelineRequirements
	ID         string             `json:"id"`
	Key        string             `json:"key"`
	Label      string             `json:"label"`
	Color      string             `json:"color"`
	Order      int                `json:"order"`
	Kind       string             `json:"role"`
	Position   map[string]float64 `json:"position"`
	WIP        *int               `json:"wipLimit"`
	Individual *int               `json:"wipLimitPerPerformer"`
	Counts     bool               `json:"countsTowardWip"`
	Board      bool               `json:"countsTowardBoardWip"`
	Exit       []string           `json:"exitRequiredFields"`
	ExitHooks  []string           `json:"exitWorkflowIds"`
}

type oldPipeline struct {
	ID         string     `json:"id"`
	Key        string     `json:"key"`
	Name       string     `json:"name"`
	Active     *bool      `json:"active"`
	Default    bool       `json:"isDefault"`
	Success    string     `json:"successLabel"`
	Failure    string     `json:"failureLabel"`
	Reopen     string     `json:"reopenLabel"`
	WIP        *int       `json:"wipLimit"`
	Individual *int       `json:"wipLimitPerPerformer"`
	Protected  []string   `json:"protectedStageIds"`
	Stages     []oldStage `json:"stages"`
	Edges      []struct {
		pipelineRequirements
		ID     string `json:"id"`
		Name   string `json:"name"`
		From   string `json:"fromStageId"`
		To     string `json:"toStageId"`
		Active *bool  `json:"active"`
	} `json:"transitions"`
}

func readPipeline(name string, raw []byte) (*pipelineOwner, error) {
	var p pipelineOwner
	c := &p.Config
	c.Status, c.Model, c.Entered, c.Duration = "status", "pipeline", "stageEnteredAt", "stageDuration"
	if !metadata.ValidObjectKey(name) || jsonv2.Unmarshal(raw, &p, jsonv2.RejectUnknownMembers(true)) != nil || p.Object != name || len(c.Models) != 1 {
		return nil, SectionError("legacy_pipeline")
	}
	seen := map[string]bool{}
	for _, key := range []string{c.Status, c.Model, c.Entered, c.Duration} {
		if seen[key] || !metadata.ValidResourceKey(key) {
			return nil, SectionError("legacy_pipeline")
		}
		seen[key] = true
	}
	m := &c.Models[0]
	if !records.ValidID(m.ID) || !m.Default || m.Active != nil && !*m.Active || m.Individual != nil || len(m.Stages) < 3 || len(m.Stages) > 100 {
		return nil, SectionError("legacy_pipeline")
	}
	return &p, nil
}

func (p *pipelineOwner) graph() (json.RawMessage, error) {
	m := &p.Config.Models[0]
	slices.SortStableFunc(m.Stages, func(a, b oldStage) int { return cmp.Compare(a.Order, b.Order) })
	byID := map[string]oldStage{}
	ids := map[string]bool{m.ID: true}
	keys := map[string]bool{}
	stages := []map[string]any{}
	var start oldStage
	finals := []oldStage{}
	for _, s := range m.Stages {
		// A custom performer and board WIP group have no one-to-one binding.
		if !records.ValidID(s.ID) || ids[s.ID] || keys[s.Key] || s.Key == "" || s.Label == "" || s.Individual != nil || s.Board ||
			m.WIP != nil && s.Counts != (s.Kind == "start" || s.Kind == "normal") {
			return nil, SectionError("legacy_pipeline")
		}
		ids[s.ID], keys[s.Key] = true, true
		byID[s.ID] = s
		stage := map[string]any{"key": s.Key, "kind": s.Kind}
		switch s.Kind {
		case "start":
			if start.Key != "" || len(s.Effects) > 0 || len(s.Hooks) > 0 {
				return nil, SectionError("legacy_pipeline")
			}
			start = s
		case "normal":
		case "success", "failure":
			finals = append(finals, s)
		default:
			return nil, SectionError("legacy_pipeline")
		}
		if len(s.Required) > 0 {
			stage["required"] = s.Required
		}
		if len(s.Conditions) > 0 {
			stage["entry"] = s.Conditions
		}
		if s.WIP != nil {
			stage["wip"] = *s.WIP
		}
		stages = append(stages, stage)
	}
	if start.Key == "" || len(finals) != 2 || finals[0].Kind == finals[1].Kind {
		return nil, SectionError("legacy_pipeline")
	}
	for _, id := range m.Protected {
		if byID[id].Key == "" {
			return nil, SectionError("legacy_pipeline")
		}
	}
	edges := []map[string]any{}
	add := func(from, to oldStage, r pipelineRequirements) error {
		if from.Key == "" || to.Key == "" || from.Key == to.Key || len(r.Conditions) > 0 {
			return SectionError("legacy_pipeline")
		}
		edge := map[string]any{"from": from.Key, "to": to.Key}
		required := slices.Concat(from.Exit, r.Required)
		if len(required) > 0 {
			slices.Sort(required)
			edge["required"] = slices.Compact(required)
		}
		if effects := slices.Concat(to.Effects, r.Effects); len(effects) > 0 {
			edge["effects"] = effects
		}
		var hooks []string
		for _, id := range slices.Concat(from.ExitHooks, r.Hooks, to.Hooks) {
			if !records.ValidID(id) {
				return SectionError("legacy_pipeline")
			}
			hooks = append(hooks, workflowKey(id))
		}
		if len(hooks) > 0 {
			edge["hooks"] = hooks
		}
		edges = append(edges, edge)
		return nil
	}
	for _, e := range m.Edges {
		from := byID[e.From]
		if ids[e.ID] || !records.ValidID(e.ID) || from.Kind == "success" || from.Kind == "failure" {
			return nil, SectionError("legacy_pipeline")
		}
		ids[e.ID] = true
		if e.Active != nil && !*e.Active {
			continue
		}
		if err := add(from, byID[e.To], e.pipelineRequirements); err != nil {
			return nil, err
		}
	}
	// Reopening to the start is always available in v1. Its optional last
	// visited target is record-specific and cannot become a global edge.
	for _, end := range finals {
		if err := add(end, start, pipelineRequirements{}); err != nil {
			return nil, err
		}
	}
	graph := map[string]any{"field": p.Config.Status, "stages": stages, "transitions": edges}
	if m.WIP != nil {
		graph["wip"] = *m.WIP
	}
	return json.Marshal(graph)
}

// Only a full restore owns the pipeline section and its generated columns.
// Keep the original archive intact for the value and visit importers.
func preparePipelines(sections map[string][]byte) error {
	for _, key := range slices.Sorted(maps.Keys(sections)) {
		name, ok := strings.CutPrefix(key, "pipeline:")
		if !ok {
			continue
		}
		owner, err := readPipeline(name, sections[key])
		if err != nil {
			return err
		}
		if _, err = owner.graph(); err != nil {
			return err
		}
		entity, err := jsonutil.ParseObject(sections["entity:"+name])
		fields, _ := entity["fields"].(map[string]any)
		if err != nil || fields == nil || entity["key"] != name {
			return SectionError("legacy_pipeline")
		}
		c := owner.Config
		for field, role := range map[string]string{c.Status: "status", c.Model: "model", c.Entered: "enteredAt", c.Duration: "duration"} {
			f, _ := fields[field].(map[string]any)
			config, _ := f["config"].(map[string]any)
			if config["pipelineRole"] != role {
				return SectionError("legacy_pipeline")
			}
			switch role {
			case "status":
				if f["type"] != "enum" || config["allowCustomOptions"] == true {
					return SectionError("legacy_pipeline")
				}
				delete(config, "pipelineRole")
				delete(config, "pipelinePolicyRevision")
				if err := owner.checkOptions(config, sections); err != nil {
					return err
				}
			case "model":
				if f["type"] != "short_text" || f["defaultValue"] != c.Models[0].ID {
					return SectionError("legacy_pipeline")
				}
			case "enteredAt":
				if f["type"] != "datetime" {
					return SectionError("legacy_pipeline")
				}
			case "duration":
				if f["type"] != "duration" || f["storage"] != "virtual" {
					return SectionError("legacy_pipeline")
				}
			}
			if role != "status" {
				delete(fields, field)
			}
		}
		sections["entity:"+name] = entityJSON(entity)
	}
	return nil
}

func (p *pipelineOwner) checkOptions(config map[string]any, sections map[string][]byte) error {
	source, _ := config["optionSource"].(map[string]any)
	raw := config["options"]
	if source["kind"] == "catalog" {
		input, err := jsonutil.ParseValue(sections["catalogs"])
		items, ok := input.([]any)
		if err != nil || !ok || raw != nil {
			return SectionError("legacy_pipeline")
		}
		for _, item := range items {
			cat, _ := item.(map[string]any)
			if stringValue(cat, "id") == "" || stringValue(cat, "id") != stringValue(source, "catalogId") {
				continue
			}
			owner, _ := cat["owner"].(map[string]any)
			if raw != nil || owner["kind"] != "pipeline" || owner["objectKey"] != p.Object || owner["statusField"] != p.Config.Status || cat["active"] == false {
				return SectionError("legacy_pipeline")
			}
			delete(cat, "owner")
			raw = cat["items"]
		}
		sections["catalogs"] = entityJSON(items)
	}
	options, err := entityOptions(raw, true)
	if err != nil {
		return SectionError("legacy_pipeline")
	}
	active := map[string]map[string]any{}
	for _, option := range options {
		if option["active"] == true {
			active[option["key"].(string)] = option
		}
	}
	if len(active) != len(p.Config.Models[0].Stages) {
		return SectionError("legacy_pipeline")
	}
	for _, stage := range p.Config.Models[0].Stages {
		o := active[stage.Key]
		if o["label"] != strings.TrimSpace(stage.Label) || stage.Color != "" && o["color"] != stage.Color {
			return SectionError("legacy_pipeline")
		}
	}
	return nil
}

// PipelineValues removes only the generated v1 storage columns. Their source
// identity, current stage and entry timestamp are checked before migration.
func PipelineValues(object string, sections map[string][]byte, values map[string]any) error {
	owner, err := pipelineForRows(object, sections)
	if err != nil {
		return err
	}
	return owner.convertValues(values)
}

// Batch imports decode the immutable configuration once for the object.
func pipelineForRows(object string, sections map[string][]byte) (*pipelineOwner, error) {
	if raw, ok := sections["pipeline:"+object]; ok {
		return readPipeline(object, raw)
	}
	return nil, nil
}

func (owner *pipelineOwner) convertValues(values map[string]any) error {
	if owner == nil {
		return nil
	}
	if _, err := owner.current(values); err != nil {
		return err
	}
	delete(values, owner.Config.Model)
	delete(values, owner.Config.Entered)
	delete(values, owner.Config.Duration)
	return nil
}

// PipelineVisit follows the native interval model. A v1 change is the
// beginning of the destination stage, not the end of its duration.
type PipelineVisit struct {
	Object, Field, Stage, ID string
	Entered                  time.Time
	Exited                   *time.Time
}

func (p *pipelineOwner) current(values map[string]any) (PipelineVisit, error) {
	c := &p.Config
	current := stringValue(values, c.Status)
	entered, err := time.Parse(time.RFC3339Nano, stringValue(values, c.Entered))
	if err != nil || values[c.Model] != c.Models[0].ID || values[c.Duration] != nil ||
		!slices.ContainsFunc(c.Models[0].Stages, func(s oldStage) bool { return s.Key == current }) {
		return PipelineVisit{}, SectionError("legacy_pipeline")
	}
	return PipelineVisit{Object: p.Object, Field: c.Status, Stage: current, ID: stringValue(values, "record_id"), Entered: entered}, nil
}

func PipelineVisits(sections map[string][]byte) ([]PipelineVisit, error) {
	bad := SectionError("legacy_pipeline")
	owners := map[string]*pipelineOwner{}
	current := map[string]PipelineVisit{}
	for section, raw := range sections {
		name, ok := strings.CutPrefix(section, "pipeline:")
		if !ok {
			continue
		}
		owner, err := readPipeline(name, raw)
		if err != nil {
			return nil, bad
		}
		owners[name] = owner
		rows, err := sectionRows(sections, "records:"+name)
		if err != nil {
			return nil, bad
		}
		for id, row := range rows {
			v, err := owner.current(property(row, "values"))
			ident := property(row, "identity")
			if err != nil || !records.ValidID(id) || v.ID != id || ident["id"] != id || current[id].ID != "" {
				return nil, bad
			}
			if ident["deleted_at"] != nil {
				deleted, err := time.Parse(time.RFC3339Nano, stringValue(ident, "deleted_at"))
				if err != nil || deleted.Before(v.Entered) {
					return nil, bad
				}
				v.Exited = &deleted
			}
			current[id] = v
		}
	}
	rows, err := sectionRows(sections, "collaboration")
	if err != nil {
		return nil, bad
	}
	type entry struct {
		from, stage string
		entered     time.Time
	}
	changes := map[string][]entry{}
	for token, raw := range rows {
		table, _, _ := strings.Cut(token, "/")
		if table != "mp_pipeline_history" {
			continue
		}
		row, _ := raw.(map[string]any)
		id := stringValue(row, "record_id")
		v := current[id]
		owner := owners[v.Object]
		if owner == nil || !matchesRow(table, token, row) || row["object_key"] != v.Object || row["pipeline_id"] != owner.Config.Models[0].ID {
			return nil, bad
		}
		entered, err := time.Parse(time.RFC3339Nano, stringValue(row, "entered_at"))
		if err != nil || entered.After(v.Entered) {
			return nil, bad
		}
		e := entry{entered: entered}
		for _, stage := range owner.Config.Models[0].Stages {
			if stage.ID == row["to_stage_id"] {
				e.stage = stage.Key
			}
			if stage.ID == row["from_stage_id"] {
				e.from = stage.Key
			}
		}
		if e.stage == "" || e.from == "" && row["from_stage_id"] != nil {
			return nil, bad
		}
		changes[id] = append(changes[id], e)
	}
	var visits []PipelineVisit
	for _, id := range slices.Sorted(maps.Keys(current)) {
		v := current[id]
		history := changes[id]
		slices.SortFunc(history, func(a, b entry) int { return a.entered.Compare(b.entered) })
		for i, e := range history {
			if i == len(history)-1 {
				if e.stage != v.Stage || !e.entered.Equal(v.Entered) {
					return nil, bad
				}
				break
			}
			next := history[i+1]
			if next.from != e.stage || !next.entered.After(e.entered) {
				return nil, bad
			}
			visits = append(visits, PipelineVisit{Object: v.Object, Field: v.Field, ID: id, Stage: e.stage, Entered: e.entered, Exited: &next.entered})
		}
		// Existing records may predate history collection. Always restore the
		// authoritative current interval, including the time of soft deletion.
		visits = append(visits, v)
	}
	return visits, nil
}

func matchesRow(table, token string, row map[string]any) bool {
	id := stringValue(row, "id")
	return records.ValidID(id) && token == table+"/"+string(entityJSON([]string{id}))
}
