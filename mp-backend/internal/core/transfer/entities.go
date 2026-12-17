package transfer

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// ConvertEntities adapts only the selected physical definitions. The caller
// publishes the resulting complete instance documents together through the
// metadata manager. Unrelated archive sections have independent owners.
func ConvertEntities(current *metadata.Catalog, sections map[string][]byte) (ImportDefinitions, error) {
	changes, err := convertEntities(current, sections, false)
	if err != nil || changes.empty() {
		return changes, err
	}
	// Selected definitions inherit v1's built-in labels even when the archive
	// carries no installation overrides. Resolve them before splitting catalogs.
	if err = translateObjects(current, changes.Objects, sections, true); err != nil {
		return ImportDefinitions{}, err
	}
	return changes, nil
}

func convertEntities(current *metadata.Catalog, sections map[string][]byte, allCatalogs bool) (ImportDefinitions, error) {
	if current == nil {
		return ImportDefinitions{}, badEntity
	}
	source := current.Definitions()
	batch := map[string]*legacyEntity{}
	var problems entityIssues
	for _, section := range slices.Sorted(maps.Keys(sections)) {
		name, ok := strings.CutPrefix(section, "entity:")
		if !ok {
			continue
		}
		if !metadata.ValidObjectKey(name) {
			return ImportDefinitions{}, badEntity
		}
		if _, exists := source.Objects[name]; exists && !current.ObjectAccess(name).Open {
			problems.add(name, "", "legacy_managed")
			continue
		}
		obj, err := jsonutil.ParseObject(sections[section])
		if err != nil || obj["key"] != name {
			problems.add(name, "", "legacy_definition")
			continue
		}
		entity, issues := decodeEntity(current, source, name, obj)
		if len(issues) > 0 {
			problems = append(problems, issues...)
			continue
		}
		if raw, ok := sections["pipeline:"+name]; ok {
			owner, err := readPipeline(name, raw)
			if err != nil {
				return ImportDefinitions{}, err
			}
			graph, err := owner.graph()
			if err != nil {
				return ImportDefinitions{}, err
			}
			entity.object.Settings["pipeline"] = graph
		}
		batch[name] = entity
	}
	// Resolve dependencies only after every selected object has decoded.
	// An invalid target must not generate misleading errors on its peers.
	if len(problems) > 0 {
		return ImportDefinitions{}, problems
	}
	names := slices.Sorted(maps.Keys(batch))
	for _, name := range names {
		if err := batch[name].bindRelations(current, source, batch); err != nil {
			problems.add(name, "", "legacy_relation")
		}
	}
	if len(problems) > 0 {
		return ImportDefinitions{}, problems
	}
	catalogs, err := convertCatalogs(source, batch, sections["catalogs"], allCatalogs)
	if err != nil {
		return ImportDefinitions{}, err
	}
	changes := map[string]json.RawMessage{}
	for _, name := range names {
		entity := batch[name]
		prior, exists := source.Objects[name]
		doc, changed, err := entity.merge(current, prior, exists)
		if err != nil {
			problems.add(name, "", "legacy_definition")
			continue
		}
		if changed {
			raw, err := json.Marshal(doc)
			if err != nil {
				return ImportDefinitions{}, badEntity
			}
			changes[name] = raw
		}
	}
	if len(problems) > 0 {
		return ImportDefinitions{}, problems
	}
	return ImportDefinitions{Objects: changes, Catalogs: catalogs}, nil
}

// Archive values may be sensitive. Never wrap parser or compiler messages
// containing fragments of a submitted configuration at this boundary.
var badEntity = fmt.Errorf("%w: unsupported or conflicting entity definition", metadata.ErrInvalidChange)

// Keep the metadata error classification while exposing only addressed
// validation issues through the normal record error response.
type entityIssues []error

func (e entityIssues) Error() string        { return badEntity.Error() }
func (e entityIssues) Is(target error) bool { return target == metadata.ErrInvalidChange }
func (e entityIssues) Unwrap() []error      { return e }

func (e *entityIssues) add(object, field, code string) {
	if !metadata.ValidResourceKey(field) {
		field = ""
	}
	*e = append(*e, &records.FieldError{Object: object, Field: field, Code: code})
}

type legacyEntity struct {
	name      string
	object    metadata.Object
	relations map[string]any
	indexes   metadata.ObjectIndexes
	catalogs  map[string]bool
}

func entityKeys(m map[string]any, allowed ...string) bool {
	for key := range m {
		if !slices.Contains(allowed, key) {
			return false
		}
	}
	return m != nil
}

func entityJSON(v any) json.RawMessage {
	// All source values come from the strict JSON decoder.
	b, _ := json.Marshal(v)
	return b
}

func entityFlag(m map[string]any, key string) bool {
	value, ok := m[key]
	return !ok || value == false
}

func decodeEntity(current *metadata.Catalog, defs metadata.Definitions, name string, m map[string]any) (*legacyEntity, entityIssues) {
	var issues entityIssues
	if !entityKeys(m, "formatVersion", "key", "titleField", "persistence", "fields", "relations", "indexes", "access", "archived", "deleted", "serviceManaged", "feedEnabled", "ui") ||
		m["formatVersion"] != json.Number("2") || !entityFlag(m, "deleted") {
		issues.add(name, "", "legacy_definition")
		return nil, issues
	}
	if v, ok := m["persistence"]; ok && v != "physical" {
		issues.add(name, "", "legacy_definition")
		return nil, issues
	}
	if !entityFlag(m, "serviceManaged") {
		issues.add(name, "", "legacy_managed")
	}
	if !entityFlag(m, "feedEnabled") {
		issues.add(name, "", "legacy_feed")
	}
	if raw, ok := m["access"]; ok && !matchesOwnership(current, name, raw) {
		issues.add(name, "", "legacy_ownership")
	}
	title, _ := m["titleField"].(string)
	fields, _ := m["fields"].(map[string]any)
	if !metadata.ValidResourceKey(title) || fields[title] == nil {
		issues.add(name, "", "legacy_definition")
		return nil, issues
	}
	e := &legacyEntity{
		name: name,
		object: metadata.Object{
			Fields:    map[string]metadata.Field{},
			Relations: map[string]metadata.Relation{},
			Settings:  map[string]json.RawMessage{"titleField": entityJSON(title)},
		},
		catalogs: map[string]bool{},
		indexes:  metadata.ObjectIndexes{Fields: []metadata.FieldIndex{}, Groups: []metadata.IndexGroup{}},
	}
	if ui, ok := m["ui"]; ok && !e.applyPresentation(ui) {
		issues.add(name, "", "legacy_ui")
	}
	if archived, ok := m["archived"]; ok {
		if value, valid := archived.(bool); !valid {
			issues.add(name, "", "legacy_definition")
		} else if value {
			e.object.Settings["archived"] = entityJSON(true)
		}
	}
	if v, ok := m["relations"]; ok {
		e.relations, _ = v.(map[string]any)
		if e.relations == nil {
			issues.add(name, "", "legacy_relation")
		}
	}
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		raw, _ := fields[key].(map[string]any)
		config, _ := raw["config"].(map[string]any)
		if config["pipelineRole"] != nil || config["pipelinePolicyRevision"] != nil {
			issues.add(name, key, "legacy_pipeline")
			continue
		}
		f, err := e.field(defs, key, raw)
		if err != nil {
			issues.add(name, key, "legacy_field")
			continue
		}
		e.object.Fields[key] = f
	}
	if raw, ok := m["indexes"]; ok && len(issues) == 0 && e.parseIndexes(raw) != nil {
		issues.add(name, "", "legacy_definition")
	}
	return e, issues
}

// A definition publication cannot install an independent owner or group
// binding. Confirm the effective ACL before accepting either declaration.
func matchesOwnership(current *metadata.Catalog, name string, raw any) bool {
	acl, _ := raw.(map[string]any)
	if !entityKeys(acl, "ownerField", "groupField") {
		return false
	}
	p, exists := current.ObjectACL(name)
	for key, value := range acl {
		if !exists || key == "ownerField" && value != p.OwnerField || key == "groupField" && value != p.GroupField {
			return false
		}
	}
	return true
}

// Only these UI settings have direct equivalents in the object manager.
// View preferences have their own conversion. Schedule roles are object settings.
func (e *legacyEntity) applyPresentation(raw any) bool {
	ui, _ := raw.(map[string]any)
	if !entityKeys(ui, "icon", "color", "navigation", "tasksEnabled", "bookingEnabled", "taskDeadlineField", "schedule") {
		return false
	}
	for _, key := range []string{"icon", "color"} {
		if raw, ok := ui[key]; ok {
			value, valid := raw.(string)
			if !valid {
				return false
			}
			if key == "color" {
				value = fieldtypes.ObjectPaletteColor(value)
			}
			e.object.Settings[key] = entityJSON(value)
		}
	}
	for _, key := range []string{"tasksEnabled", "bookingEnabled", "taskDeadlineField"} {
		if value, ok := ui[key]; ok {
			e.object.Settings[key] = entityJSON(value)
		}
	}
	if _, ok := ui["schedule"]; ok {
		mapping := property(property(ui, "schedule"), "mapping")
		if mapping == nil || stringValue(mapping, "startField") == "" {
			return false
		}
		for role, key := range scheduleRoles {
			if value := stringValue(mapping, role); value != "" {
				e.object.Settings[key] = entityJSON(value)
			}
		}
	}
	if raw, ok := ui["navigation"]; ok {
		nav, _ := raw.(map[string]any)
		visible, valid := nav["visible"].(bool)
		if !entityKeys(nav, "visible") || !valid {
			return false
		}
		e.object.Settings["showNavigation"] = entityJSON(visible)
	}
	return true
}

func (e *legacyEntity) field(defs metadata.Definitions, name string, raw map[string]any) (metadata.Field, error) {
	var f metadata.Field
	if !metadata.ValidResourceKey(name) || slices.Contains([]string{"id", "version", "recordId", "deletedAt", "createdBy", "createdAt", "updatedAt", "updatedBy"}, name) || !entityKeys(raw, "type", "required", "defaultValue", "storage", "source", "editability", "config", "archived", "deleted", "formula", "api", "query", "presentation", "showInFeed", "hidden", "rules") {
		return f, badEntity
	}
	f.Type, _ = raw["type"].(string)
	ft, ok := defs.FieldTypes[f.Type]
	if !ok || slices.Contains([]string{"password_hash", "createdBy", "createdAt", "updatedAt", "updatedBy"}, f.Type) {
		return f, badEntity
	}
	if source, set := raw["source"]; set && source != "user" {
		return f, badEntity
	}
	if v, set := raw["storage"]; set && (ft.Relation != "" && v != "relation" || ft.Relation == "" && v != "column") {
		return f, badEntity
	}
	settings := map[string]any{}
	if config, present := raw["config"]; present {
		values, _ := config.(map[string]any)
		if values == nil {
			return f, badEntity
		}
		maps.Copy(settings, values)
	}
	for key, value := range raw {
		switch key {
		case "type", "config", "storage", "source":
			continue
		}
		if _, duplicate := settings[key]; duplicate {
			return f, badEntity
		}
		settings[key] = value
	}
	if name == "name" && f.Type == "short_text" {
		if _, set := settings["required"]; !set {
			settings["required"] = false
		}
	}
	if v, ok := settings["defaultValue"]; ok && v != nil && f.Type == "currency" {
		code, ok := settings["currency"].(string)
		if !ok || code == "" {
			return f, badEntity
		}
		amount, ok := v.(string)
		if !ok {
			return f, badEntity
		}
		settings["defaultValue"] = map[string]any{"currency": code, "value": amount}
	}
	if source, ok := settings["optionSource"]; ok {
		src, _ := source.(map[string]any)
		if src["kind"] == "catalog" {
			id, _ := src["catalogId"].(string)
			if !records.ValidID(id) || !entityKeys(src, "kind", "catalogId") {
				return f, badEntity
			}
			if _, duplicate := settings["options"]; duplicate {
				return f, badEntity
			}
			e.catalogs[id] = true
		} else if src["kind"] != "local" || len(src) != 1 {
			return f, badEntity
		}
	}
	if raw, present := settings["options"]; present {
		values, err := entityOptions(raw, true)
		if err != nil {
			return f, err
		}
		settings["options"] = values
	}
	f.Settings = map[string]json.RawMessage{}
	for key, value := range settings {
		if _, known := ft.Settings[key]; !known || key == "systemManaged" || key == "workflowService" || key == "access" {
			return f, badEntity
		}
		f.Settings[key] = entityJSON(value)
	}
	return f, nil
}

func (e *legacyEntity) parseIndexes(raw any) error {
	values, ok := raw.([]any)
	if !ok {
		return badEntity
	}
	names := map[string]bool{}
	for _, value := range values {
		m, _ := value.(map[string]any)
		key, _ := m["key"].(string)
		if !entityKeys(m, "key", "fields", "unique", "method") || !metadata.ValidResourceKey(key) || names[key] {
			return badEntity
		}
		names[key] = true
		if method, set := m["method"]; set && method != "btree" {
			return badEntity
		}
		unique, ok := m["unique"].(bool)
		if _, set := m["unique"]; set && !ok {
			return badEntity
		}
		var fields []string
		if json.Unmarshal(entityJSON(m["fields"]), &fields) != nil || len(fields) == 0 {
			return badEntity
		}
		for _, k := range fields {
			if e.object.Fields[k].Type == "" {
				return badEntity
			}
		}
		if len(fields) == 1 {
			e.indexes.Fields = append(e.indexes.Fields, metadata.FieldIndex{Field: fields[0], Unique: unique})
		} else if unique {
			e.indexes.Groups = append(e.indexes.Groups, metadata.IndexGroup{Fields: fields, Unique: true})
		} else {
			return badEntity
		}
	}
	return nil
}

// Resolve both ends in a second pass. A one-to-many declaration stores
// its key on the single-valued endpoint. Many-to-many keeps the declared
// source as the owner so both endpoints address one physical edge.
func (e *legacyEntity) bindRelations(current *metadata.Catalog, defs metadata.Definitions, batch map[string]*legacyEntity) error {
	for _, key := range slices.Sorted(maps.Keys(e.relations)) {
		raw, _ := e.relations[key].(map[string]any)
		if !metadata.ValidResourceKey(key) || !entityKeys(raw, "kind", "sourceField", "target", "targetField", "targetKey", "allowedTargets", "inverseGeneration", "archived", "deleted") || !entityFlag(raw, "archived") || !entityFlag(raw, "deleted") {
			return badEntity
		}
		source, _ := raw["sourceField"].(string)
		kind, _ := raw["kind"].(string)
		relation := metadata.Relation{}
		many := kind == "many_to_many" || kind == "one_to_many" || kind == "polymorphic_to_many"
		field := e.object.Fields[source]
		if field.Type != "relation" && !many || field.Type != "relation_many" && many {
			return badEntity
		}
		if _, exists := e.object.Relations[source]; exists {
			return badEntity
		}
		if kind == "polymorphic_to_one" || kind == "polymorphic_to_many" {
			if raw["target"] != nil || raw["targetField"] != nil || raw["targetKey"] != nil || json.Unmarshal(entityJSON(raw["allowedTargets"]), &relation.Targets) != nil || len(relation.Targets) == 0 {
				return badEntity
			}
			if v, ok := raw["inverseGeneration"]; ok && v != "none" {
				return badEntity
			}
			slices.Sort(relation.Targets)
			for i, target := range relation.Targets {
				if i > 0 && relation.Targets[i-1] == target {
					return badEntity
				}
			}
			field.Type = "parent"
			if many {
				field.Type = "parent_many"
			}
			e.object.Fields[source] = field
		} else {
			if _, ok := raw["allowedTargets"]; ok {
				return badEntity
			}
			if _, ok := raw["inverseGeneration"]; ok {
				return badEntity
			}
			target, _ := raw["target"].(string)
			relation.Targets = []string{target}
			inverse, _ := raw["targetField"].(string)
			if v, ok := raw["targetField"]; ok && v != nil && !metadata.ValidResourceKey(inverse) {
				return badEntity
			}
			if k, ok := raw["targetKey"]; ok && k != inverse {
				return badEntity
			}
			reverse := metadata.Relation{Targets: []string{e.name}}
			expected := "relation_many"
			switch kind {
			case "one_to_many":
				if inverse == "" {
					return badEntity
				}
				expected = "relation"
				relation.InverseOf = inverse
			case "one_to_one":
				expected = "relation"
				e.indexes.Fields = append(e.indexes.Fields, metadata.FieldIndex{Field: source, Unique: true})
				reverse.InverseOf = source
			case "many_to_one", "many_to_many":
				reverse.InverseOf = source
			default:
				return badEntity
			}
			if inverse != "" {
				if other := batch[target]; other != nil {
					if other.object.Fields[inverse].Type != expected || target == e.name && inverse == source {
						return badEntity
					}
					if _, already := other.object.Relations[inverse]; already {
						return badEntity
					}
					other.object.Relations[inverse] = reverse
				} else {
					// A retry can select one side of an installed pair. The
					// unselected endpoint must already match in both directions.
					peer, ok := current.RelationBinding(target, inverse)
					if !ok || peer.TargetObject != e.name || peer.InverseField != source || defs.Objects[target].Fields[inverse].Type != expected || !bytes.Equal(entityJSON(defs.Objects[target].Relations[inverse]), entityJSON(reverse)) {
						return badEntity
					}
				}
			}
		}
		for _, target := range relation.Targets {
			if _, exists := defs.Objects[target]; exists {
				if !current.ObjectUse(target).ManualRelationTarget {
					return badEntity
				}
			} else if batch[target] == nil {
				return badEntity
			}
		}
		e.object.Relations[source] = relation
	}
	return nil
}

// Preserve the active document on an additive import. In particular a
// subset of fields in the archive cannot remove unrelated settings or links.
func (e *legacyEntity) merge(current *metadata.Catalog, prior metadata.Object, exists bool) (metadata.Object, bool, error) {
	obj := e.object
	for name, f := range obj.Fields {
		_, has := obj.Relations[name]
		if !has && exists {
			// In v1 only the declaring side has a relation document.
			if pair, ok := current.RelationBinding(e.name, name); ok && pair.InverseField != "" {
				obj.Relations[name] = prior.Relations[name]
				has = true
			}
		}
		if has != slices.Contains([]string{"relation", "relation_many", "parent", "parent_many"}, f.Type) {
			return obj, false, badEntity
		}
	}
	if !exists {
		if len(e.indexes.Fields) > 0 || len(e.indexes.Groups) > 0 {
			obj.Settings["indexes"] = entityJSON(e.indexes)
		}
		return obj, true, nil
	}
	if prior.Archived() != obj.Archived() {
		return obj, false, badEntity
	}
	indexes := current.Indexes(e.name)
	added := map[string]bool{}
	for name, setting := range obj.Settings {
		if !bytes.Equal(prior.Settings[name], setting) {
			return obj, false, badEntity
		}
	}
	for name, f := range obj.Fields {
		if old, ok := prior.Fields[name]; ok {
			sameField := bytes.Equal(entityJSON(old), entityJSON(f)) || sameGeneratedField(current, e.name, name, old, f)
			if !sameField || !bytes.Equal(entityJSON(prior.Relations[name]), entityJSON(obj.Relations[name])) {
				return obj, false, badEntity
			}
			continue
		}
		prior.Fields[name] = f
		if r, ok := obj.Relations[name]; ok {
			prior.Relations[name] = r
		}
		added[name] = true
	}
	// An index on existing columns could change the accepted data or
	// silently alter duplicate detection. Leave that to the manager.
	indexed := false
	for _, idx := range e.indexes.Fields {
		if added[idx.Field] {
			indexes.Fields = append(indexes.Fields, idx)
			indexed = true
		} else if !slices.Contains(indexes.Fields, idx) {
			return obj, false, badEntity
		}
	}
	for _, group := range e.indexes.Groups {
		if slices.ContainsFunc(group.Fields, func(name string) bool { return added[name] }) {
			indexes.Groups = append(indexes.Groups, group)
			indexed = true
		} else if !slices.ContainsFunc(indexes.Groups, func(g metadata.IndexGroup) bool {
			return g.Unique == group.Unique && slices.Equal(g.Fields, group.Fields)
		}) {
			return obj, false, badEntity
		}
	}
	if indexed {
		prior.Settings["indexes"] = entityJSON(indexes)
	}
	// Generated fields do not belong in an instance override.
	for _, key := range []string{"createdAt", "updatedAt", "createdBy", "updatedBy", "tags"} {
		delete(prior.Fields, key)
		delete(prior.Relations, key)
	}
	return prior, len(added) > 0, nil
}

func entityOptions(raw any, active bool) ([]map[string]any, error) {
	items, ok := raw.([]any)
	if !ok {
		return nil, badEntity
	}
	result := make([]map[string]any, 0, len(items))
	seen := map[string]bool{}
	for i, item := range items {
		m, _ := item.(map[string]any)
		if key, ok := item.(string); ok {
			m = map[string]any{"key": key, "label": key}
		}
		if !entityKeys(m, "id", "key", "label", "order", "active", "color", "icon", "description") {
			return nil, badEntity
		}
		key, _ := m["key"].(string)
		label, _ := m["label"].(string)
		if !fieldtypes.ValidOption(key) || seen[key] || strings.TrimSpace(label) == "" {
			return nil, badEntity
		}
		seen[key] = true
		m["label"] = strings.TrimSpace(label)
		if v, ok := m["active"]; ok {
			value, ok := v.(bool)
			if !ok {
				return nil, badEntity
			}
			m["active"] = active && value
		} else {
			m["active"] = active
		}
		if _, ok := m["order"]; !ok {
			m["order"] = i
		}
		if _, ok := m["color"]; !ok {
			m["color"] = "#607d8b"
		}
		result = append(result, m)
	}
	return result, nil
}

// A full restore includes standalone catalogs. An explicit subset brings
// along only references from the selected definitions, once per UUID.
func convertCatalogs(defs metadata.Definitions, batch map[string]*legacyEntity, raw []byte, all bool) (map[string]json.RawMessage, error) {
	consumers := map[string]string{}
	for _, name := range slices.Sorted(maps.Keys(batch)) {
		for id := range batch[name].catalogs {
			if consumers[id] == "" {
				consumers[id] = name
			}
		}
	}
	if !all && len(consumers) == 0 {
		return nil, nil
	}
	var catalogs []any
	if raw != nil {
		value, err := jsonutil.ParseValue(raw)
		var ok bool
		if catalogs, ok = value.([]any); err != nil || !ok {
			return nil, badEntity
		}
	}
	used := map[string]bool{}
	additions := map[string]json.RawMessage{}
	for _, item := range catalogs {
		m, _ := item.(map[string]any)
		id := stringValue(m, "id")
		target := consumers[id]
		if target == "" && !all {
			continue
		}
		if used[id] || !metadata.ValidCatalogID(id) || !entityKeys(m, "id", "key", "label", "active", "items") {
			if target == "" {
				return nil, badEntity
			}
			var issues entityIssues
			code := "legacy_definition"
			if stringValue(property(m, "owner"), "kind") == "pipeline" {
				code = "legacy_pipeline"
			}
			issues.add(target, "", code)
			return nil, issues
		}
		used[id] = true
		active := true
		if v, set := m["active"]; set {
			var ok bool
			active, ok = v.(bool)
			if !ok {
				return nil, badEntity
			}
		}
		options, err := entityOptions(m["items"], active)
		if err != nil {
			return nil, err
		}
		name := strings.TrimSpace(stringValue(m, "label"))
		if name == "" {
			name = strings.TrimSpace(stringValue(m, "key"))
		}
		if name == "" {
			return nil, badEntity
		}
		doc := entityJSON(metadata.OptionCatalog{Name: name, Options: entityJSON(options)})
		if current, exists := defs.OptionCatalogs[id]; exists {
			if !sameCatalog(current, doc) {
				return nil, badEntity
			}
		} else {
			additions[id] = doc
		}
	}
	for id := range consumers {
		if _, installed := defs.OptionCatalogs[id]; !used[id] && !installed {
			return nil, badEntity
		}
	}
	return additions, nil
}
