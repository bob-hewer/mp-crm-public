package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (r *RecordRepository) RecordSchema(ctx context.Context, p access.Principal, object string) (records.RecordSchema, error) {
	var view records.RecordSchema
	err := r.run(ctx, p, func(t *recordTx) error {
		canWrite, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		view = records.RecordSchema{Object: object, Revision: t.cat.Digest(), MaxHops: expressions.MaxHops, Fields: map[string]records.FieldDescription{}}
		attrs := map[string][]metadata.Attribute{}
		for _, a := range t.cat.Attributes(object) {
			attrs[a.Field] = append(attrs[a.Field], a)
		}
		keys, _ := t.cat.RecordFields(object)
		for _, key := range keys {
			field, err := t.describeRecordField(object, key, attrs[key], canWrite)
			if err != nil {
				return err
			}
			if len(field.Attributes) != 0 {
				view.Fields[key] = field
			}
		}
		// Only disclose complete keys. A partial composite would incorrectly
		// imply a stronger constraint and could reveal hidden attributes.
		if t.cat.ObjectSetting(object, "/settings/uniqueSets").Visible {
			visible := map[string]bool{}
			for name, f := range view.Fields {
				if !t.cat.FieldSetting(object, name, "/key").Visible {
					continue
				}
				for _, a := range f.Attributes {
					visible[schema.AttributeColumn(a.Key)] = true
				}
			}
			for _, key := range t.compositeKeys[object] {
				if !slices.ContainsFunc(key.Columns, func(col string) bool { return !visible[col] }) {
					view.UniqueSets = append(view.UniqueSets, slices.Clone(key.Fields))
				}
			}
		}
		if schema.HasTrashMarker(object) && t.cat.ObjectUse(object).Filterable && t.cat.ObjectSetting(object, "/settings/duplicateFields").Visible {
			for _, key := range t.duplicateKeys[object] {
				name := key.Fields[0]
				f, ok := view.Fields[name]
				if !ok || !t.cat.FieldSetting(object, name, "/key").Visible {
					continue
				}
				if filterableKey(f, key) {
					view.DuplicateFields = append(view.DuplicateFields, name)
				}
			}
		}
		if err := t.describeLocalRules(view); err != nil {
			return err
		}
		var title string
		if json.Unmarshal(t.defs.Objects[object].Settings["titleField"], &title) == nil {
			if _, visible := view.Fields[title]; visible {
				view.TitleField = title
			}
		}
		return nil
	})
	if err != nil {
		return records.RecordSchema{}, err
	}
	return view, nil
}

func filterableKey(f records.FieldDescription, key schema.CompositeKey) bool {
	for _, attr := range key.Attributes {
		if !slices.ContainsFunc(f.Attributes, func(a records.AttributeDescription) bool { return a.Key == attr && len(a.Operators) > 0 }) {
			return false
		}
	}
	return true
}

func (t *recordTx) describeRecordField(object, key string, attrs []metadata.Attribute, canWrite bool) (records.FieldDescription, error) {
	var out records.FieldDescription
	d := t.decisions[object]
	if !d.Permits("read", metadata.AnyScope, key) || !records.ReadableField(t.cat, t.actor, object, key) {
		return out, nil
	}
	f, ft, _ := t.cat.RecordField(object, key)
	out.Type, out.Component, out.Relation = f.Type, ft.Component, ft.Relation
	out.Multiple = ft.Collection || ft.Relation == "many" || ft.Relation == "parents"
	if ft.Relation != "" {
		for _, target := range t.cat.RelationTargets(object, key) {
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
			return out, nil
		}
	}
	// Never send raw object definitions, candidate policies, validation
	// predicates, hidden program inputs, defaults, ACLs or workflow settings.
	out.Settings = map[string]json.RawMessage{}
	for _, name := range []string{"label", "description", "presentation", "required", "editability", "nullable", "min", "max", "minLength", "maxLength", "minItems", "maxItems", "preserveEmpty", "precision", "currency", "allowCustomOptions", "options", "materialized", "allowCreate", "unique"} {
		if raw := f.Settings[name]; raw != nil && t.cat.FieldSetting(object, key, "/settings/"+name).Visible {
			out.Settings[name] = raw
		}
	}
	can := func(action string) bool {
		if object == "User" || !canWrite || !d.AllowsObject(object, action) || !records.WritableField(t.cat, t.actor, object, key, action == "create") {
			return false
		}
		if t.checkFields(object, d, action, metadata.AnyScope, []string{key}) != nil {
			return false
		}
		return ft.Relation == "" || t.checkFields(object, d, relationAction(d, key), metadata.AnyScope, []string{key}) == nil
	}
	out.Create, out.Update = can("create"), can("update")
	for _, a := range attrs {
		use := t.cat.AttributeUse(object, a.Key)
		if !use.Visible || !d.PermitsValue("read", metadata.AnyScope, key, a.Key) {
			if a.Storage != "derived" {
				out.Create = false
				out.Update = false
			}
			continue
		}
		info := records.AttributeDescription{Key: a.Key, Role: a.Role, Kind: a.Kind}
		if a.Kind == "result" {
			guard, err := t.computationAccess(object, key)
			if err != nil {
				return out, err
			}
			if guard == nil || !guard(metadata.AnyScope) {
				continue
			}
			calc, ok := t.cat.Computation(object, key)
			if !ok {
				continue
			}
			info.Kind = calc.Program.Result
			if guard(metadata.ScopeAll) {
				out.Program = t.cat.VisibleProgram(object, key)
				if f.Type == "lookup" && t.cat.FieldSetting(object, key, "/settings/calculation/mode").Visible {
					out.Settings["mode"], _ = json.Marshal(calc.Mode)
				}
			}
		}
		if use.Filterable {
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
						info.Operators = []string{"has"}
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
	return out, nil
}

// Use the comparison type checker also used by SQL. The value to the right
// of oneOf is a list, while the value to the right of contains is scalar.
func fieldOperators(kind string) []string {
	var supported []string
	for _, op := range []string{"eq", "ne", "lt", "lte", "gt", "gte", "contains", "notContains", "startsWith", "oneOf", "notOneOf", "isNull"} {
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
