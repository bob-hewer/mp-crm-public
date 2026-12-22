package transfer

import (
	"cmp"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// V1 stores a graph by UUID separately from the entity. The current model
// uses stable enum keys for stage and pipeline identities.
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
	if !metadata.ValidObjectKey(name) || jsonv2.Unmarshal(raw, &p, jsonv2.RejectUnknownMembers(true)) != nil || p.Object != name || len(c.Models) == 0 || len(c.Models) > 30 {
		return nil, SectionError("legacy_pipeline")
	}
	seen := map[string]bool{}
	for _, key := range []string{c.Status, c.Model, c.Entered, c.Duration} {
		if seen[key] || !metadata.ValidResourceKey(key) {
			return nil, SectionError("legacy_pipeline")
		}
		seen[key] = true
	}
	primary := -1
	ids, keys := map[string]bool{}, map[string]bool{}
	for i, m := range c.Models {
		if !records.ValidID(m.ID) || ids[m.ID] || keys[m.Key] || m.Active != nil && !*m.Active || m.Individual != nil ||
			len(m.Stages) < 3 || len(m.Stages) > 100 || m.Default && primary != -1 {
			return nil, SectionError("legacy_pipeline")
		}
		if m.Default {
			primary = i
		}
		ids[m.ID], keys[m.Key] = true, true
		for _, s := range m.Stages {
			if ids[s.ID] {
				return nil, SectionError("legacy_pipeline")
			}
			ids[s.ID] = true
		}
	}
	if primary < 0 {
		return nil, SectionError("legacy_pipeline")
	}
	// Keep the default first even if the archive orders the options differently.
	c.Models[0], c.Models[primary] = c.Models[primary], c.Models[0]
	return &p, nil
}

// A single pipeline is implicit. Stage entry and elapsed time come from
// visits. Keep the status and any multi-pipeline selector as record fields.
func (p *pipelineOwner) replacedFieldRole(field string) string {
	if p == nil {
		return ""
	}
	switch field {
	case p.Config.Model:
		if len(p.Config.Models) == 1 {
			return "model"
		}
	case p.Config.Entered:
		return "enteredAt"
	case p.Config.Duration:
		return "duration"
	}
	return ""
}

func (p *pipelineOwner) model(id string) *oldPipeline {
	for i := range p.Config.Models {
		if p.Config.Models[i].ID == id {
			return &p.Config.Models[i]
		}
	}
	return nil
}

func (p *pipelineOwner) graph() (json.RawMessage, error) {
	c := p.Config
	graph, err := c.Models[0].graph()
	if err != nil {
		return nil, err
	}
	graph["field"] = c.Status
	if len(c.Models) > 1 {
		graph["selector"], graph["key"] = c.Model, c.Models[0].Key
		var alternatives []map[string]any
		for i := 1; i < len(c.Models); i++ {
			other, err := c.Models[i].graph()
			if err != nil {
				return nil, err
			}
			other["key"] = c.Models[i].Key
			alternatives = append(alternatives, other)
		}
		graph["alternatives"] = alternatives
	} else {
		// Single graphs have no selector. Preserve each usable identifier
		// independently so older archives can still use the native defaults.
		primary := c.Models[0]
		if fieldtypes.ValidOption(primary.Key) {
			graph["key"] = primary.Key
		}
		label := strings.TrimSpace(primary.Name)
		if label != "" && !strings.ContainsRune(label, 0) && utf8.RuneCountInString(label) <= fieldtypes.MaxOptionLabel {
			graph["label"] = label
		}
	}
	return json.Marshal(graph)
}

func (m *oldPipeline) graph() (map[string]any, error) {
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
		if len(s.Exit) > 0 {
			exit := slices.Clone(s.Exit)
			slices.Sort(exit)
			stage["exitRequired"] = slices.Compact(exit)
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
		required := slices.Clone(r.Required)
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
	graph := map[string]any{"stages": stages, "transitions": edges}
	if m.WIP != nil {
		graph["wip"] = *m.WIP
	}
	return graph, nil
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
				if len(c.Models) > 1 {
					var options []map[string]any
					for _, m := range c.Models {
						options = append(options, map[string]any{"key": m.Key, "label": m.Name})
					}
					fields[field] = map[string]any{"type": "enum", "defaultValue": c.Models[0].Key, "config": map[string]any{"options": options}}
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
			if owner.replacedFieldRole(field) != "" {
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
	// V1 permits the same status in different pipelines only when its label
	// and colour agree. It occurs just once in the shared option catalogue.
	used := map[string]bool{}
	for _, model := range p.Config.Models {
		for _, stage := range model.Stages {
			o := active[stage.Key]
			if o["label"] != strings.TrimSpace(stage.Label) || stage.Color != "" && o["color"] != stage.Color {
				return SectionError("legacy_pipeline")
			}
			used[stage.Key] = true
		}
	}
	if len(used) != len(active) {
		return SectionError("legacy_pipeline")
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
	v, err := owner.current(values)
	if err != nil {
		return err
	}
	if len(owner.Config.Models) > 1 {
		values[owner.Config.Model] = v.model.Key
	} else {
		delete(values, owner.Config.Model)
	}
	delete(values, owner.Config.Entered)
	delete(values, owner.Config.Duration)
	return nil
}

// PipelineVisit follows the native interval model. A v1 change is the
// beginning of the destination stage, not the end of its duration.
type PipelineVisit struct {
	model                    *oldPipeline
	Pipeline, Origin         string
	Object, Field, Stage, ID string
	Entered                  time.Time
	Exited                   *time.Time
}

func (p *pipelineOwner) current(values map[string]any) (PipelineVisit, error) {
	c := &p.Config
	current := stringValue(values, c.Status)
	entered, err := time.Parse(time.RFC3339Nano, stringValue(values, c.Entered))
	m := p.model(stringValue(values, c.Model))
	if err != nil || m == nil || values[c.Duration] != nil ||
		!slices.ContainsFunc(m.Stages, func(s oldStage) bool { return s.Key == current }) {
		return PipelineVisit{}, SectionError("legacy_pipeline")
	}
	key := ""
	if !m.Default {
		key = m.Key
	}
	return PipelineVisit{model: m, Pipeline: key, Origin: "unknown", Object: p.Object, Field: c.Status, Stage: current, ID: stringValue(values, "record_id"), Entered: entered}, nil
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
		from, stage, origin string
		entered             time.Time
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
		if owner == nil || !matchesRow(table, token, row) || row["object_key"] != v.Object || row["pipeline_id"] != v.model.ID {
			return nil, bad
		}
		entered, err := time.Parse(time.RFC3339Nano, stringValue(row, "entered_at"))
		if err != nil || entered.After(v.Entered) {
			return nil, bad
		}
		e := entry{entered: entered, origin: "unknown"}
		switch row["source"] {
		case "create", "activation":
			e.origin = row["source"].(string)
		case "transition":
			e.origin = "reopen"
		}
		if row["transition_id"] != nil {
			if !records.ValidID(stringValue(row, "transition_id")) {
				return nil, bad
			}
			e.origin = "transition"
		}
		for _, stage := range v.model.Stages {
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
				v.Origin = e.origin
				if e.stage != v.Stage || !e.entered.Equal(v.Entered) {
					return nil, bad
				}
				break
			}
			next := history[i+1]
			if next.from != e.stage || !next.entered.After(e.entered) {
				return nil, bad
			}
			visits = append(visits, PipelineVisit{model: v.model, Pipeline: v.Pipeline, Origin: e.origin, Object: v.Object, Field: v.Field, ID: id, Stage: e.stage, Entered: e.entered, Exited: &next.entered})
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

// The v1 widget stores UUIDs. Bind them before dropping the v1 model;
// stale references must never widen a metric to every pipeline or stage.
func (b *presentationBuilder) pipelineMetric(object string, raw json.RawMessage) (*presentation.PipelineMetric, bool) {
	var spec struct {
		Operation    string `json:"operation"`
		Pipeline     string `json:"pipelineId"`
		Stage        string `json:"stageId"`
		From         string `json:"from"`
		To           string `json:"to"`
		GroupByStage bool   `json:"groupByStage"`
	}
	p := b.pipelines[object]
	if p == nil || jsonv2.Unmarshal(raw, &spec, jsonv2.RejectUnknownMembers(true)) != nil {
		return nil, false
	}
	m := p.model(spec.Pipeline)
	if m == nil {
		return nil, false
	}
	metric := &presentation.PipelineMetric{Operation: spec.Operation, Field: p.Config.Status, From: spec.From, To: spec.To}
	if len(p.Config.Models) > 1 {
		metric.Pipeline = m.Key
	}
	if spec.Stage != "" {
		for _, s := range m.Stages {
			if s.ID == spec.Stage {
				metric.Stage = s.Key
				break
			}
		}
		if metric.Stage == "" {
			return nil, false
		}
	}
	return metric, metric.Valid()
}
