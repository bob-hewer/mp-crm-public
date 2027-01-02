package metadata

import (
	"errors"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/records/identity"
)

func readPolicy(file string, factory, doc document) (ManagerProtection, error) {
	var p ManagerProtection
	if factory == nil {
		return p, errors.New("protection has no matching factory definition")
	}
	if strings.HasPrefix(file, "field-types/") {
		return decodeTypePolicy(doc)
	}
	if err := decodeSource(doc, &p); err != nil {
		return p, err
	}
	original, _ := factory["fields"].(document)
	for name := range p.Fields {
		if _, ok := original[name]; !ok && !isAuditField(name) && name != "tags" {
			return p, fmt.Errorf("unknown factory field %q", name)
		}
	}
	return p, nil
}

// Validate persisted policy as well as policy read from factory documents.
// Type declarations, generated fields and relation roles are the sources
// of truth for which metadata settings can exist.
func prepareProtection(d *Definitions) error {
	if len(d.Protection) == 0 {
		return nil
	}
	for _, key := range slices.Sorted(maps.Keys(d.Protection)) {
		p := d.Protection[key]
		category, name, _ := strings.Cut(key, "/")
		var err error
		switch category {
		case "objects":
			o, ok := d.Objects[name]
			if !ok {
				return fmt.Errorf("unknown protection object %s", key)
			}
			err = validateNode(p, "object", FieldType{})
			for id, record := range p.Records {
				if !identity.Valid(id) {
					return fmt.Errorf("invalid protected record %s/%s", key, id)
				}
				for _, field := range record.EditableFields {
					if _, exists := o.Fields[field]; !exists {
						return fmt.Errorf("unknown editable field %s/%s", key, field)
					}
				}
			}
			for _, k := range slices.Sorted(maps.Keys(p.Fields)) {
				if err != nil {
					break
				}
				field, ok := o.Fields[k]
				if !ok {
					// The loader checks policies before installing generated fields.
					switch {
					case isAuditField(k):
						field = Field{Type: k}
					case k == "tags" && d.FieldTypes["multi_enum"].Collection:
						field = Field{Type: "multi_enum"}
					default:
						return fmt.Errorf("unknown protected field %s/%s", key, k)
					}
				}
				child := p.Fields[k]
				if isAuditField(k) && child.Open {
					return fmt.Errorf("audit field %s/%s cannot be opened", key, k)
				}
				if k == "tags" && d.FieldTypes["multi_enum"].Collection && child.Open {
					return fmt.Errorf("tag field %s/%s cannot be opened", key, k)
				}
				if err = validateNode(child, "field", d.FieldTypes[field.Type]); err != nil {
					return fmt.Errorf("%s/fields/%s: %w", key, k, err)
				}
			}
		case "field-types":
			ft, ok := d.FieldTypes[name]
			if !ok {
				return fmt.Errorf("unknown protected field type %s", key)
			}
			err = validateNode(p, "type", ft)
		default:
			return fmt.Errorf("invalid protection entry %s", key)
		}
		if err != nil {
			return fmt.Errorf("%s: %w", key, err)
		}
	}
	return nil
}

func validateNode(p ManagerProtection, kind string, ft FieldType) error {
	if p.CatalogEditable && (kind != "field" || !p.Visible || ft.Settings["optionSource"].Kind == "") {
		return errors.New("catalog editing requires a visible choice field")
	}
	if p.Open && !p.Visible {
		return errors.New("hidden metadata cannot be opened")
	}
	if (p.AddFields || p.AddRelations) && (!p.Open || kind != "object") || p.AddRelations && !p.AddFields {
		return errors.New("adding fields and their bindings requires an open object")
	}
	if kind != "object" && (len(p.Records) > 0 || len(p.Fields) > 0 || p.ObjectUse != nil) {
		return errors.New("fields and objectUse require an object")
	}
	if kind == "object" && (p.Use != nil || len(p.Attributes) > 0) {
		return errors.New("field and attribute use require a field or field type")
	}
	if kind != "type" && p.Composition != nil {
		return errors.New("composition access requires a field type")
	}
	if kind != "type" && p.SettingDefault != nil {
		return errors.New("instance setting defaults require a field type")
	}
	for role, a := range p.Attributes {
		if a.Open && !a.Visible {
			return fmt.Errorf("hidden attribute role %s cannot be opened", role)
		}
		if !slices.ContainsFunc(ft.Attributes, func(t AttributeTemplate) bool { return t.Role == role }) {
			return fmt.Errorf("unknown attribute role %q", role)
		}
	}
	for path := range p.Settings {
		a := pointerParts(path)
		if !validProperty(kind, ft, a) {
			return fmt.Errorf("unknown %s property %s", kind, path)
		}
	}
	return nil
}

func arrayIndex(s string) (int, bool) {
	n, err := strconv.Atoi(s)
	return n, err == nil && n >= 0 && strconv.Itoa(n) == s
}
func validInstanceSetting(ft FieldType, a []string) bool {
	if len(a) < 2 || a[0] != "settings" {
		return false
	}
	decl, ok := ft.Settings[a[1]]
	if !ok {
		return false
	}
	if len(a) == 2 {
		return true
	}
	if decl.Kind == "textList" && len(a) == 3 {
		_, ok := arrayIndex(a[2])
		return ok
	}
	return structuredSettingPath(decl, a[2:])
}
func validProperty(kind string, ft FieldType, a []string) bool {
	if len(a) == 0 {
		return false
	}
	switch kind {
	case "object":
		if len(a) < 2 || a[0] != "settings" {
			return false
		}
		_, basic := baseObjectSettings[a[1]]
		return !basic || len(a) == 2
	case "field", "type":
		if len(a) == 1 && (a[0] == "type" || a[0] == "key") {
			return true
		}
		// Targets are an unordered set; their canonical order cannot convey authority.
		if a[0] == "relation" {
			return ft.Relation != "" && (len(a) == 1 || len(a) == 2 && (a[1] == "targets" || a[1] == "cascadeDelete" || a[1] == "inverseOf" && (ft.Relation == "many" || ft.Relation == "one")))
		}
		return validInstanceSetting(ft, a)
	}
	return false
}

func defaultCustomField(ft FieldType) ManagerProtection {
	full := SettingAccess{true, true}
	p := ManagerProtection{Visible: true, Open: true, Settings: map[string]SettingAccess{"/type": full, "/key": {Visible: true}}}
	if ft.Relation != "" {
		p.Settings["/relation"] = full
	}
	for s := range ft.Settings {
		p.Settings["/settings/"+escapePointer(s)] = full
	}
	return p
}
func defaultCustomObject(o Object, d Definitions) ManagerProtection {
	p := ManagerProtection{Visible: true, Open: true, AddFields: true, AddRelations: true, ObjectUse: &ObjectUseAccess{Visible: true, Navigation: true, Relatable: true, ManualRelationTarget: true, Filterable: true, Calculable: true}, Settings: map[string]SettingAccess{}, Fields: map[string]ManagerProtection{}}
	for k := range baseObjectSettings {
		// Keep grants and digests stable. Object type, deletion and ownership switches
		// inherit archive access. Only explicit sources carry implicitName.
		if k == "objectType" || k == "deleted" || k == "implicitName" || k == "assigneeEnabled" || k == "groupEnabled" || linkSetting(k) {
			continue
		}
		p.Settings["/settings/"+k] = SettingAccess{true, true}
	}
	for k := range o.Settings {
		p.Settings["/settings/"+escapePointer(k)] = SettingAccess{true, true}
	}
	for k, f := range o.Fields {
		p.Fields[k] = defaultCustomField(d.FieldTypes[f.Type])
	}
	if _, exists := o.Fields["name"]; !exists && string(o.Settings["implicitName"]) != "false" {
		if ft, ok := d.FieldTypes["short_text"]; ok {
			p.Fields["name"] = defaultCustomField(ft)
		}
	}
	for _, k := range auditFields {
		p.Fields[k] = ManagerProtection{Visible: true}
	}
	return p
}
func defaultCustomType() ManagerProtection {
	full := SettingAccess{true, true}
	return ManagerProtection{Visible: true, Open: true, Composition: &full, SettingDefault: &full, Use: &UseAccess{Visible: true, Filterable: true, Calculable: true}}
}

// Convert a field's local metadata-property path to its definition path.
// Relation bindings live outside the fields map in the wire format but belong
// to the same field in the manager.
func wireRule(field, local string) string {
	if local == "/relation" || strings.HasPrefix(local, "/relation/") {
		return "/relations/" + escapePointer(field) + strings.TrimPrefix(local, "/relation")
	}
	return "/fields/" + escapePointer(field) + local
}
func mergeOverride(factory, patch document, p ManagerProtection, added map[string]bool) error {
	if !p.Visible || !p.Open {
		return nil
	}
	rules := map[string]SettingAccess{}
	maps.Copy(rules, p.Settings)
	for field, child := range p.Fields {
		if !child.Visible || !child.Open {
			continue
		}
		for path, rule := range child.Settings {
			rules[wireRule(field, path)] = rule
		}
	}
	fields, _ := patch["fields"].(document)
	existing, _ := factory["fields"].(document)
	for name := range fields {
		if _, exists := existing[name]; exists || !p.AddFields {
			continue
		}
		added[name] = true
		rules["/fields/"+escapePointer(name)] = SettingAccess{true, true}
		if p.AddRelations {
			rules["/relations/"+escapePointer(name)] = SettingAccess{true, true}
		}
	}
	return (overrideAccess{rules: rules}).merge(factory, patch, "")
}

// Type checks use field-relative pointers; object checks include the fields map.
type overrideAccess struct {
	rules     map[string]SettingAccess
	fallback  *SettingAccess
	fieldRoot bool
}

func (a overrideAccess) allowsNull(path string) bool {
	if a.fieldRoot {
		return path == "/settings/defaultValue"
	}
	parts := pointerParts(path)
	return len(parts) == 4 && parts[0] == "fields" && parts[2] == "settings" && parts[3] == "defaultValue"
}
func (a overrideAccess) wholeEditable(path string) bool {
	if !propertyAccess(a.rules, path, a.fallback).Editable {
		return false
	}
	for nested, r := range a.rules {
		if strings.HasPrefix(nested, path+"/") && !r.Editable {
			return false
		}
	}
	return true
}
func (a overrideAccess) merge(base, patch document, parent string) error {
	for _, key := range slices.Sorted(maps.Keys(patch)) {
		value := patch[key]
		path := parent + "/" + escapePointer(key)
		old, exists := base[key]
		if value == nil && !a.allowsNull(path) {
			return fmt.Errorf("%s: removal is not allowed", path)
		}
		if children, ok := value.(document); ok {
			target, wasMap := old.(document)
			if !wasMap {
				if exists && !a.wholeEditable(path) {
					continue
				}
				target = document{}
			}
			if len(children) == 0 && !a.wholeEditable(path) {
				continue
			}
			if err := a.merge(target, children, path); err != nil {
				return err
			}
			if exists || len(target) != 0 || len(children) == 0 {
				base[key] = target
			}
			continue
		}
		if list, ok := value.([]any); ok && !a.wholeEditable(path) {
			prior, _ := old.([]any)
			if len(list) == 0 || len(list) != len(prior) {
				continue
			}
			for i, item := range list {
				if reflect.DeepEqual(prior[i], item) {
					continue
				}
				n := fmt.Sprint(i)
				cell := document{n: prior[i]}
				if err := a.merge(cell, document{n: item}, path); err != nil {
					return err
				}
				prior[i] = cell[n]
			}
			continue
		}
		if !a.wholeEditable(path) {
			continue
		}
		base[key] = value
	}
	return nil
}
