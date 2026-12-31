package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (r *RecordRepository) RecordSchema(ctx context.Context, p access.Principal, object string, relatedFields ...string) (records.RecordSchema, error) {
	var view records.RecordSchema
	err := r.run(ctx, p, func(t *recordTx) error {
		canWrite, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		view, err = t.recordSchema(object, canWrite)
		if err != nil {
			return err
		}
		if p.KeyID == "" && canWrite {
			watch, err := t.observeViews(object)
			if err != nil {
				return err
			}
			view.ObserveView = watch
		}
		return t.describeRelated(&view, relatedFields)
	})
	if err != nil {
		return records.RecordSchema{}, err
	}
	return view, nil
}

func (t *recordTx) recordSchema(object string, canWrite bool) (records.RecordSchema, error) {
	view, err := t.projectSchema(object, canWrite, nil)
	if err != nil {
		return records.RecordSchema{}, err
	}
	scopes, err := t.visibleTaskFieldScopes(object)
	if err != nil {
		return records.RecordSchema{}, err
	}
	attachTaskFieldScopes(&view, scopes)
	return view, nil
}

func (t *recordTx) projectSchema(object string, canWrite bool, keys []string) (records.RecordSchema, error) {
	canWrite = canWrite && !reservationObject(object)
	view := records.RecordSchema{Object: object, Revision: t.cat.Digest(), MaxHops: t.cat.MaxHops(), Fields: map[string]records.FieldDescription{}}
	if t.actor.KeyID == "" {
		view.Validation = records.EditorValidation()
		policy := t.kanban
		policy.Manage = t.decisions[object].Admin
		view.Kanban = &policy
	}
	partial := keys != nil
	if !partial {
		keys, _ = t.cat.RecordFields(object)
	}
	translations := t.cat.Translations(object)
	pending := slices.Clone(keys)
	seen := map[string]bool{}
	for len(pending) > 0 {
		key := pending[0]
		pending = pending[1:]
		if seen[key] {
			continue
		}
		seen[key] = true
		attrs := t.editorFields[object][key]
		if len(attrs) == 0 {
			continue
		}
		field, err := t.describeRecordField(object, key, attrs, canWrite)
		if err != nil {
			return records.RecordSchema{}, err
		}
		if len(field.Attributes) == 0 {
			continue
		}
		captions := map[string]string{}
		for locale, text := range translations {
			if label := text.Fields[key]; label != "" {
				captions[locale] = label
			}
		}
		if len(captions) > 0 {
			if field.Settings == nil {
				field.Settings = map[string]json.RawMessage{}
			}
			field.Settings["translations"], _ = json.Marshal(captions)
		}
		if t.actor.KeyID == "" && key == t.decisions[object].AssigneeField() && t.relationIdentityVisible(object, key, metadata.AnyScope) {
			view.AssigneeField = key
		}
		if key == t.cat.TagField(object) {
			view.TagField = key
		}
		// The browser pins the rich document outside ordinary field rows. A
		// legacy text field with the same key retains its own presentation.
		if t.actor.KeyID == "" && key == "description" && field.Type == "rich_text" {
			view.DescriptionField = key
		}
		// Project each role only after the actual field has passed the
		// reader's grants. Partial schemas may expose a single endpoint.
		if field.ComponentOnly {
			if role := t.cat.ScheduleRole(object, key); role != "" {
				if view.Schedule == nil {
					view.Schedule = make(map[string]string)
				}
				view.Schedule[role] = key
			}
		}
		view.Fields[key] = field
		if partial {
			if field.Program != nil {
				for _, path := range field.Program.Dependencies {
					first, _, _ := strings.Cut(path, ".")
					name, _, _ := strings.Cut(first, ":")
					if input, ok := t.cat.RecordInputField(object, name); ok {
						pending = append(pending, input)
					} else {
						pending = append(pending, name)
					}
				}
			}
			if rule, ok := t.editorRules[object][key]; ok {
				pending = append(pending, t.localInputs(object, rule)...)
			}
		}
	}
	t.describePipelines(&view, canWrite)
	if !partial && t.actor.KeyID == "" {
		t.describeObjectViews(&view)
	}
	t.describeIndexes(&view)
	if err := t.describeLocalRules(view); err != nil {
		return records.RecordSchema{}, err
	}
	title := t.cat.TitleField(object)
	if _, visible := view.Fields[title]; visible {
		view.TitleField = title
	}
	return view, nil
}

// Expose the public stage choices, never private transition guards or effects.
func (t *recordTx) describePipelines(view *records.RecordSchema, canWrite bool) {
	m := t.pipelines[view.Object]
	if m == nil || !t.cat.ObjectSetting(view.Object, "/settings/pipeline").Visible {
		return
	}
	labels := map[string]string{}
	for _, key := range []string{m.Field, m.Selector} {
		if key == "" {
			continue
		}
		field, ok := view.Fields[key]
		if !ok || !t.cat.FieldSetting(view.Object, key, "/settings/options").Visible {
			return
		}
		if key == m.Selector {
			var options []json.RawMessage
			if json.Unmarshal(field.Settings["options"], &options) != nil {
				return
			}
			for _, option := range options {
				var item struct{ Key, Label string }
				if json.Unmarshal(option, &item) == nil {
					labels[item.Key] = item.Label
				}
			}
		}
	}
	for _, graph := range m.Variants() {
		label := labels[graph.Key]
		if m.Selector == "" {
			// Leave an unnamed legacy pipeline localizable by the client.
			label = graph.Label
		} else if label == "" {
			label = graph.Key
		}
		description := records.PipelineDescription{
			Key: graph.Key, Label: label, Field: m.Field, Selector: m.Selector, Stages: graph.StageOrder,
			Start: graph.Start, Success: graph.Success, Failure: graph.Failure,
			CompleteLabel: graph.CompleteLabel, CancelLabel: graph.CancelLabel,
		}
		// A draft has no row scope yet. Preview only potential destinations,
		// using the same permissions as the object-wide list of actions.
		if canWrite {
			for _, action := range t.stageActions(view.Object, graph, graph.Start, metadata.PotentialScopes) {
				description.StartActions = append(description.StartActions, action.To)
			}
		}
		view.Pipelines = append(view.Pipelines, description)
	}
}

// A partial key would misrepresent a constraint and could reveal hidden
// attributes. Use the same physical columns as the corresponding index.
func (t *recordTx) describeIndexes(view *records.RecordSchema) {
	object := view.Object
	indexes := t.cat.Indexes(object)
	if (len(indexes.Fields) == 0 && len(indexes.Groups) == 0) || !t.cat.ObjectSetting(object, "/settings/indexes").Visible {
		return
	}
	// Presence means readable. The value indicates whether the caller can
	// also use the attribute to filter records.
	filterable := map[string]bool{}
	for name, f := range view.Fields {
		if !t.cat.FieldSetting(object, name, "/key").Visible {
			continue
		}
		for _, a := range f.Attributes {
			filterable[schema.AttributeColumn(a.Key)] = len(a.Operators) > 0
		}
	}
	hidden := func(col string) bool {
		_, ok := filterable[col]
		return !ok
	}
	// Once either list is visible, the other is always an array, even if
	// all of its entries are hidden from this principal.
	visible := metadata.ObjectIndexes{Fields: []metadata.FieldIndex{}, Groups: []metadata.IndexGroup{}}
	canFilter := t.cat.ObjectUse(object).Filterable
	for _, index := range indexes.Fields {
		key := t.uniqueFields[object][index.Field]
		if !index.Unique {
			key = schema.ComparisonKey(t.cat, object, []string{index.Field})
		}
		if len(key.Columns) == 0 || slices.ContainsFunc(key.Columns, hidden) {
			continue
		}
		// A readable unique constraint still applies when searching is disabled.
		if !canFilter || slices.ContainsFunc(key.Columns, func(col string) bool { return !filterable[col] }) {
			if !index.Unique {
				continue
			}
			index.Dedup = false
		}
		index.Dedup = index.Dedup && schema.HasTrashMarker(object)
		visible.Fields = append(visible.Fields, index)
	}
	for _, group := range indexes.Groups {
		key := schema.ComparisonKey(t.cat, object, group.Fields)
		if len(key.Columns) != 0 && !slices.ContainsFunc(key.Columns, hidden) {
			visible.Groups = append(visible.Groups, group)
		}
	}
	if len(visible.Fields) != 0 || len(visible.Groups) != 0 {
		view.Indexes = &visible
	}
}

func (t *recordTx) describeRecordField(object, key string, attrs []metadata.Attribute, canWrite bool) (records.FieldDescription, error) {
	var out records.FieldDescription
	d := t.decisions[object]
	if !d.Permits("read", metadata.PotentialScopes, key) || !records.ReadableField(t.cat, t.actor, object, key) {
		return out, nil
	}
	f, ft, _ := t.cat.RecordField(object, key)
	out.Type, out.Component, out.Relation = f.Type, ft.Component, ft.Relation
	// Browser cards can request a preview even for an ordinary column with
	// a server-only formula. Source and dependency disclosure stay separate.
	out.Calculated = t.actor.KeyID == "" && t.cat.HasComputation(object, key)
	if f.Type == "rich_text" {
		out.Document = document.Describe()
	}
	out.Multiple = ft.Collection || ft.Relation == "many" || ft.Relation == "parents"
	labelsOnly := false
	if ft.Relation != "" {
		targets := t.cat.RelationTargets(object, key)
		for _, target := range targets {
			err := t.allow(target, "read")
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			if err != nil {
				return out, err
			}
			out.Targets = append(out.Targets, target)
		}
		if len(out.Targets) == 0 {
			// A source label can still be displayed without offering a
			// target to open, edit or use as a query path.
			if !slices.ContainsFunc(targets, func(target string) bool { return t.relationTitle(target) != "" }) {
				return out, nil
			}
			labelsOnly = true
			canWrite = false
		} else if t.actor.KeyID == "" {
			// A readable label alone must never expose the opposite endpoint.
			binding, _ := t.cat.RelationBinding(object, key)
			if binding.InverseField != "" && t.visiblePairedEndpoint(object, key) &&
				t.visiblePairedEndpoint(binding.TargetObject, binding.InverseField) {
				out.InverseField = binding.InverseField
			}
		}
	}
	// Never send raw object definitions, candidate policies, validation
	// predicates, hidden program inputs, defaults, ACLs or workflow settings.
	out.Settings = map[string]json.RawMessage{}
	settings := []string{
		"label", "description", "descriptionEnabled", "presentation", "required", "visible", "editability", "nullable", "min", "max",
		"minLength", "maxLength", "minItems", "maxItems", "preserveEmpty", "precision", "currency",
		"allowCustomOptions", "options", "materialized", "allowCreateRelation", "displayMode", "displayFormat",
		"relativeDisplay", "format", "defaultCountry",
	}
	if t.actor.KeyID == "" && f.Type == "currency" {
		settings = append(settings, "defaultCurrency")
	}
	if labelsOnly {
		settings = []string{"label", "description", "descriptionEnabled"}
	} else if f.Type == "image" {
		settings = append(settings, "mode")
	} else if id := t.cat.OptionSource(object, key); id != "" && id != metadata.TagCatalogID && t.actor.KeyID == "" {
		settings = append(settings, "optionSource")
	}
	for _, name := range settings {
		if raw := f.Settings[name]; raw != nil && t.cat.FieldSetting(object, key, "/settings/"+name).Visible {
			// JSON numbers lose significant digits in a browser before a field
			// editor can apply an exact decimal bound. Keep v1 unchanged.
			if t.actor.KeyID == "" && (name == "min" || name == "max") && (f.Type == "decimal" || f.Type == "currency") && len(raw) > 0 && raw[0] != '"' {
				raw, _ = json.Marshal(strings.TrimSpace(string(raw)))
			}
			if t.actor.KeyID != "" && name == "allowCreateRelation" {
				name = "allowCreate"
			}
			out.Settings[name] = raw
		}
	}
	if t.actor.KeyID == "" && out.Settings["allowCustomOptions"] != nil && t.cat.CustomOptionCatalog(object, key) == "" {
		delete(out.Settings, "allowCustomOptions")
	}
	// Task state, recurrence, priority and workload use factory dictionaries. Browser
	// controls need their choices even when their definitions cannot be edited.
	if t.actor.KeyID == "" && ((object == "Task" && (key == "priority" || key == "status" || key == "repeat" || key == "repeatWeekdays")) ||
		(object == "TaskStage" && key == "outcome") || (object == "TaskType" && key == "personMode")) &&
		t.cat.IsFactoryCatalog(t.cat.OptionSource(object, key)) {
		out.Settings["options"] = f.Settings["options"]
	}
	if key == t.cat.TagField(object) {
		catalog, err := t.tagCatalog()
		if err != nil {
			return out, err
		}
		items := catalog.Items
		if t.actor.KeyID != "" {
			// Option values must round-trip through the same public write API.
			items = slices.Clone(items)
			for i := range items {
				items[i].Key = items[i].Label
			}
		}
		out.Settings["options"], err = json.Marshal(items)
		if err != nil {
			return out, err
		}
		out.Settings["presentation"] = f.Settings["presentation"]
		// The key codec is extensible only inside the server. Submitted choices
		// are always checked against the live catalog before a write.
		delete(out.Settings, "allowCustomOptions")
	}
	can := func(action string) bool {
		if object == "User" || !canWrite || !d.AllowsObject(object, action) || !records.WritableField(t.cat, t.actor, object, key, action == "create") {
			return false
		}
		if t.checkFields(object, d, action, metadata.PotentialScopes, []string{key}) != nil {
			return false
		}
		return ft.Relation == "" || t.checkFields(object, d, relationAction(d, key), metadata.PotentialScopes, []string{key}) == nil
	}
	out.Create, out.Update = can("create"), can("update")
	if m := t.pipelines[object]; m != nil && (key == m.Field || key == m.Selector) {
		out.Update = false
	}
	for _, a := range attrs {
		if labelsOnly && a.Role != "name" {
			continue
		}
		use := t.cat.AttributeUse(object, a.Key)
		if !use.Visible || !d.PermitsValue("read", metadata.PotentialScopes, key, a.Key) {
			if a.Storage != "derived" {
				out.Create = false
				out.Update = false
			}
			continue
		}
		// A restriction on the only scalar also limits its field. A single
		// role of an existing compound field cannot hide the entire group.
		if t.actor.KeyID == "" && use.ComponentOnly && (len(attrs) == 1 || t.cat.FieldUse(object, key).ComponentOnly) {
			out.ComponentOnly = true
		}
		info := records.AttributeDescription{Key: a.Key, Role: a.Role, Kind: a.Kind}
		if a.Kind == "result" {
			calc, ok := t.cat.Computation(object, key)
			if !ok {
				continue
			}
			info.Kind = calc.Program.Result
			share, err := t.canShareProgram(object, key, nil)
			if err != nil {
				return out, err
			}
			if share {
				out.Program = t.cat.VisibleProgram(object, key)
				if calc.SettingKind == metadata.LookupCalculation && t.cat.FieldSetting(object, key, "/settings/calculation/mode").Visible {
					out.Settings["mode"], _ = json.Marshal(calc.Mode)
				}
			}
		}
		if use.Filterable && !labelsOnly {
			_, err := t.queryVisibility(object, a, &[]any{})
			if err != nil && !errors.Is(err, records.ErrInvalid) {
				return out, err
			}
			if err == nil {
				if ft.Relation != "" {
					if a.Role == "type" && metadata.QueryEnabled(f, "filter") {
						if path, err := t.cat.QueryPath(object, a.Key, out.Multiple); err == nil {
							for _, target := range out.Targets {
								if t.cat.ObjectUse(target).Filterable {
									info.FilterTargets = append(info.FilterTargets, target)
								}
							}
							if len(info.FilterTargets) > 0 {
								info.Operators = fieldOperators(path.Kind)
							}
						}
					}
					if a.Role == "id" && metadata.QueryEnabled(f, "filter") {
						info.Operators = []string{"has", "isNull"}
					}
				} else {
					info.Sortable = !ft.Collection && elementCast[info.Kind] != "" && metadata.QueryEnabled(f, "sort")
					if path, err := t.cat.QueryPath(object, a.Key, ft.Collection); err == nil {
						info.Operators = fieldOperators(path.Kind)
					}
				}
			}
		}
		out.Attributes = append(out.Attributes, info)
	}
	if t.actor.KeyID == "" && len(out.Targets) > 0 {
		// Empty means no eligible target. Keep readable candidates separate
		// so disabling creation never hides the existing-record picker.
		out.EditCreation = d.Admin && t.cat.FieldSetting(object, key, "/key").Visible &&
			t.cat.FieldSetting(object, key, "/settings/allowCreateRelation").Editable
		out.CreateTargets = []string{}
		out.ConditionalCreation = t.editorRules[object][key].ToggleCreate != nil
		if (out.Create || out.Update) && (out.ConditionalCreation || string(f.Settings["allowCreateRelation"]) != "false") {
			ep := endpoint{anchor: records.Ref{Object: object}, field: key}
			for _, target := range out.Targets {
				if string(t.defs.Objects[target].Settings["allowCreateRelation"]) == "false" {
					continue
				}
				allowed, err := t.canCreateRelated(ep, target)
				if err != nil {
					return out, err
				}
				if allowed {
					out.CreateTargets = append(out.CreateTargets, target)
				}
			}
		}
	}
	return out, nil
}

// An inverse link writes the new record's owning field. Use the same
// endpoint as graph authorization without disclosing a hidden field name.
// The final graph still checks the actual rows and their matching scopes.
func (t *recordTx) canCreateRelated(ep endpoint, target string) (bool, error) {
	d := t.decisions[target] // Already resolved by the target read check.
	if reservationObject(target) || !d.AllowsObject(target, "create") {
		return false, nil
	}
	field, err := t.oppositeWriteField(ep, records.Ref{Object: target})
	if err != nil || field == "" {
		return err == nil, err
	}
	return records.WritableField(t.cat, t.actor, target, field, true) &&
		t.checkFields(target, d, "create", metadata.PotentialScopes, []string{field}) == nil &&
		t.checkFields(target, d, relationAction(d, field), metadata.PotentialScopes, []string{field}) == nil, nil
}

func (t *recordTx) visiblePairedEndpoint(object, field string) bool {
	path := "/relation/inverseOf"
	if binding, _ := t.cat.RelationBinding(object, field); binding.TargetObject == "" {
		path = "/relation/targets"
	}
	return t.relationIdentityVisible(object, field, metadata.PotentialScopes) &&
		t.cat.FieldSetting(object, field, "/key").Visible &&
		t.cat.FieldSetting(object, field, path).Visible
}

// Use the comparison type checker also used by SQL. The value to the right
// of oneOf is a list, while the value to the right of contains is scalar.
func fieldOperators(kind string) []string {
	var supported []string
	for _, op := range []string{"eq", "ne", "lt", "lte", "gt", "gte", "contains", "notContains", "startsWith", "endsWith", "oneOf", "notOneOf", "isNull"} {
		rhs := strings.TrimSuffix(kind, "[]")
		switch op {
		case "oneOf", "notOneOf":
			rhs = kind + "[]"
		case "isNull":
			rhs = ""
		}
		if expressions.Validate(op, kind, rhs) == nil {
			supported = append(supported, op)
		}
	}
	return supported
}
