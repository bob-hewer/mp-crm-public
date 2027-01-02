package metadata

import (
	"maps"
	"slices"
	"strings"
)

// ManagerAccess governs discovery and opening of metadata in the manager.
type ManagerAccess struct {
	Visible bool
	Open    bool
}

// SettingAccess governs a single metadata property, addressed by a JSON pointer.
type SettingAccess struct {
	Visible  bool `json:"visible"`
	Editable bool `json:"editable"`
}

// UseAccess describes independent uses of a record value. Authorization of an actual
// record and its audience remains the responsibility of the consuming feature.
type UseAccess struct {
	Visible    bool `json:"visible"`
	Filterable bool `json:"filterable"`
	Calculable bool `json:"calculable"`
	// ComponentOnly restricts standalone display, never access to the value.
	ComponentOnly bool `json:"componentOnly,omitempty"`
}

// ObjectUseAccess describes independent ways an object can be used by CRM features.
type ObjectUseAccess struct {
	ManualRelationTarget bool `json:"manualRelationTarget"`
	Visible              bool `json:"visible"`
	Navigation           bool `json:"navigation"`
	ServiceOnly          bool `json:"serviceOnly,omitempty"`
	Relatable            bool `json:"relatable"`
	Filterable           bool `json:"filterable"`
	Calculable           bool `json:"calculable"`
}

// AttributeProtection controls one template role in the manager. A missing
// use limit inherits the allowed uses of the owning field.
type AttributeProtection struct {
	Visible bool       `json:"visible"`
	Open    bool       `json:"open"`
	Use     *UseAccess `json:"use,omitempty"`
}

// RecordProtection applies to one factory identity. Membership editing and
// changing the role's own grants are independent administrator operations.
type RecordProtection struct {
	EditableFields     []string `json:"editableFields,omitempty"`
	ProtectPermissions bool     `json:"protectPermissions,omitempty"`
}

func (c *Catalog) RecordFieldEditable(object, id, field string) bool {
	p, protected := c.definitions.Protection["objects/"+object].Records[id]
	return !protected || slices.Contains(p.EditableFields, field)
}

func (c *Catalog) ProtectedRoleIDs() []string {
	protected := []string{}
	for id, p := range c.definitions.Protection["objects/Role"].Records {
		if p.ProtectPermissions {
			protected = append(protected, id)
		}
	}
	slices.Sort(protected)
	return protected
}

// ManagerProtection is trusted policy for an object, a field type, or a field
// inside its owning object. A type policy limits every field of that type.
// The field type definition itself is outside the manager.
type ManagerProtection struct {
	CatalogEditable bool                           `json:"catalogEditable,omitempty"`
	Records         map[string]RecordProtection    `json:"records,omitempty"`
	Composition     *SettingAccess                 `json:"composition,omitempty"`
	ObjectUse       *ObjectUseAccess               `json:"objectUse,omitempty"`
	Visible         bool                           `json:"visible"`
	Open            bool                           `json:"open"`
	Settings        map[string]SettingAccess       `json:"settings,omitempty"`
	Fields          map[string]ManagerProtection   `json:"fields,omitempty"`
	AddFields       bool                           `json:"addFields,omitempty"`
	AddRelations    bool                           `json:"addRelations,omitempty"`
	SettingDefault  *SettingAccess                 `json:"settingDefault,omitempty"`
	Use             *UseAccess                     `json:"use,omitempty"`
	Attributes      map[string]AttributeProtection `json:"attributes,omitempty"`
}

func cloneProtection(in map[string]ManagerProtection) map[string]ManagerProtection {
	out := maps.Clone(in)
	for k, p := range out {
		if p.ObjectUse != nil {
			a := *p.ObjectUse
			p.ObjectUse = &a
		}
		p.Settings = maps.Clone(p.Settings)
		p.Records = maps.Clone(p.Records)
		for id, protected := range p.Records {
			protected.EditableFields = slices.Clone(protected.EditableFields)
			p.Records[id] = protected
		}
		p.Fields = cloneProtection(p.Fields)
		if p.SettingDefault != nil {
			a := *p.SettingDefault
			p.SettingDefault = &a
		}
		if p.Use != nil {
			a := *p.Use
			p.Use = &a
		}
		p.Attributes = maps.Clone(p.Attributes)
		for role, a := range p.Attributes {
			if a.Use != nil {
				u := *a.Use
				a.Use = &u
				p.Attributes[role] = a
			}
		}
		if p.Composition != nil {
			a := *p.Composition
			p.Composition = &a
		}
		out[k] = p
	}
	return out
}

var escapePointerPart = strings.NewReplacer("~", "~0", "/", "~1")
var unescapePointerPart = strings.NewReplacer("~0", "~", "~1", "/")

func escapePointer(s string) string { return escapePointerPart.Replace(s) }
func pointerParts(p string) []string {
	if !strings.HasPrefix(p, "/") {
		return nil
	}
	parts := strings.Split(p[1:], "/")
	for i, v := range parts {
		decoded := unescapePointerPart.Replace(v)
		if v == "" || escapePointer(decoded) != v {
			return nil
		}
		parts[i] = decoded
	}
	return parts
}
func (a SettingAccess) intersect(b SettingAccess) SettingAccess {
	return SettingAccess{a.Visible && b.Visible, a.Editable && b.Editable}
}
func (a UseAccess) intersect(b UseAccess) UseAccess {
	return UseAccess{
		Visible:       a.Visible && b.Visible,
		Filterable:    a.Filterable && b.Filterable,
		Calculable:    a.Calculable && b.Calculable,
		ComponentOnly: a.ComponentOnly || b.ComponentOnly,
	}
}

// A configured parent limits all its descendants. An exact leaf can be
// granted independently when its parent has no rule.
func propertyAccess(rules map[string]SettingAccess, p string, fallback *SettingAccess) SettingAccess {
	parts := pointerParts(p)
	if parts == nil {
		return SettingAccess{}
	}
	var result SettingAccess
	matched := false
	at := ""
	for _, part := range parts {
		at += "/" + escapePointer(part)
		if rule, ok := rules[at]; ok {
			if matched {
				result = result.intersect(rule)
			} else {
				result = rule
				matched = true
			}
		}
	}
	if !matched && fallback != nil {
		return *fallback
	}
	return result
}

// A caller reading/replacing an entire container must also be permitted to
// read/replace its descendants. Individual permitted leaves remain usable.
func wholeProperty(rules map[string]SettingAccess, path string, fallback *SettingAccess) SettingAccess {
	r := propertyAccess(rules, path, fallback)
	for child, limit := range rules {
		if strings.HasPrefix(child, path+"/") {
			r = r.intersect(limit)
		}
	}
	return r
}
func nodeAccess(p ManagerProtection) ManagerAccess {
	return ManagerAccess{p.Visible, p.Visible && p.Open}
}
func (c *Catalog) ObjectAccess(object string) ManagerAccess {
	access := nodeAccess(c.definitions.Protection["objects/"+object])
	if c.ObjectDeleted(object) {
		access.Open = false
	}
	return access
}
func (c *Catalog) FieldAccess(object, field string) ManagerAccess {
	f, ok := c.definitions.Objects[object].Fields[field]
	if !ok || f.Settings["workflowService"] != nil {
		return ManagerAccess{}
	}
	p := c.definitions.Protection["objects/"+object]
	local, ok := p.Fields[field]
	if !ok && (isAuditField(field) || c.TagField(object) == field) {
		local.Visible = true
	}
	typ := c.definitions.Protection["field-types/"+f.Type]
	visible := p.Visible && local.Visible && typ.Visible
	return ManagerAccess{Visible: visible, Open: visible && p.Open && local.Open && typ.Open}
}

// Publishing a field name (including through a factory list or a selector)
// requires the key itself to be visible, independently of setting access.
func (c *Catalog) listedFieldAccess(object, field string) ManagerAccess {
	access := c.FieldAccess(object, field)
	local := c.definitions.Protection["objects/"+object].Fields[field]
	typ := c.definitions.Objects[object].Fields[field].Type
	if !access.Visible || !fieldKeyVisible(local, c.definitions.Protection["field-types/"+typ]) {
		return ManagerAccess{}
	}
	return access
}

func nodeSetting(p ManagerProtection, path string) SettingAccess {
	if !p.Open || !p.Visible {
		return SettingAccess{}
	}
	return wholeProperty(p.Settings, path, nil)
}
func (c *Catalog) ObjectSetting(object, path string) SettingAccess {
	if (path == "/settings/showNavigation" || path == "/settings/allowCreateManual" || path == "/settings/allowCreateRelation") && c.objectPolicy(object).ServiceOnly {
		return SettingAccess{}
	}
	if c.ObjectDeleted(object) {
		return SettingAccess{Visible: path == "/settings/deleted" && c.ObjectAccess(object).Visible}
	}
	for _, f := range objectTypeFields {
		if path == "/settings/"+f.binding {
			return SettingAccess{Visible: c.ObjectAccess(object).Open && c.definitions.Objects[object].Settings[f.binding] != nil}
		}
	}
	if path == "/settings/objectType" {
		if !c.InstanceObject(object) {
			return SettingAccess{Visible: c.ObjectAccess(object).Open}
		}
		path = "/settings/archived"
	}
	if path == "/settings/deleted" || path == "/settings/assigneeEnabled" || path == "/settings/groupEnabled" || linkSetting(strings.TrimPrefix(path, "/settings/")) {
		if !c.InstanceObject(object) {
			return SettingAccess{}
		}
		path = "/settings/archived"
	}
	if !validProperty("object", FieldType{}, pointerParts(path)) {
		return SettingAccess{}
	}
	access := nodeSetting(c.definitions.Protection["objects/"+object], path)
	if scheduleTypes[strings.TrimPrefix(path, "/settings/")] != nil {
		access.Editable = false
	}
	return access
}
func (c *Catalog) FieldSetting(object, field, path string) SettingAccess {
	if !c.FieldAccess(object, field).Open {
		return SettingAccess{}
	}
	f := c.definitions.Objects[object].Fields[field]
	if !validProperty("field", c.definitions.FieldTypes[f.Type], pointerParts(path)) {
		return SettingAccess{}
	}
	local := c.definitions.Protection["objects/"+object].Fields[field]
	typ := c.definitions.Protection["field-types/"+f.Type]
	if path == "/key" {
		// The key is the member name in the fields map. There is no second
		// writable property and a policy cannot rename an installed field.
		return SettingAccess{Visible: fieldKeyVisible(local, typ)}
	}
	access := nodeSetting(local, path).intersect(wholeProperty(typ.Settings, path, typ.SettingDefault))
	if c.definitions.Objects[object].standardLink(field) {
		if strings.HasPrefix(path, "/relation/") {
			return SettingAccess{}
		}
		switch path {
		case "/type", "/relation", "/settings/hidden", "/settings/archived", "/settings/deleted":
			access.Editable = false
		}
	}
	switch path {
	case "/settings/descriptionEnabled":
		access = access.intersect(c.FieldSetting(object, field, "/settings/description"))
	case "/settings/hidden", "/settings/archived", "/settings/deleted":
		policy := c.policies[object]
		if field == policy.AssigneeField() || field == policy.GroupField {
			access.Editable = false
		}
	}
	switch path {
	case "/type", "/settings/hidden", "/settings/archived", "/settings/deleted":
		if c.definitions.Objects[object].typeField(field) {
			access.Editable = false
		}
		s := c.TaskSchedule(object)
		switch field {
		case s.Start, s.End, s.AllDay, s.Duration, s.Deadline:
			access.Editable = false
		}
	}
	return access
}

// IsCredential identifies values exclusively owned by credential services.
func (f Field) IsCredential() bool {
	return f.Type == "password_hash" || string(f.Settings["access"]) == `"credential"`
}

func (c *Catalog) FieldUse(object, field string) UseAccess {
	d := c.definitions
	f, ok := d.Objects[object].Fields[field]
	if !ok || f.IsCredential() || f.Inactive() {
		return UseAccess{}
	}
	typeUse := d.Protection["field-types/"+f.Type].Use
	if typeUse == nil {
		return UseAccess{}
	}
	// Scope declarations and stored program types still bind to the
	// archived object's policy. Availability is checked at the object gate.
	o := c.objectPolicy(object)
	a := typeUse.intersect(UseAccess{Visible: o.Visible, Filterable: o.Filterable, Calculable: o.Calculable})
	if restriction := d.Protection["objects/"+object].Fields[field].Use; restriction != nil {
		a = a.intersect(*restriction)
	}
	// The factory defines Task's components. Other objects opt in by binding
	// existing fields to schedule roles, which can change on publication.
	if object != "Task" && c.ScheduleRole(object, field) != "" {
		a.ComponentOnly = true
	}
	// Hiding a record field must leave its manager settings and internal
	// calculation inputs available under their own policies.
	if f.Settings["workflowService"] != nil {
		a.Filterable, a.Calculable = false, false
		a.Visible = a.Visible && c.workflowSteps
	} else if string(f.Settings["hidden"]) == "true" {
		a.Visible = false
	}
	return a
}

// TypeCompositionAccess describes access to the structure of the type itself.
func (c *Catalog) TypeCompositionAccess(typ string) SettingAccess {
	if _, ok := c.definitions.FieldTypes[typ]; !ok {
		return SettingAccess{}
	}
	if a := c.definitions.Protection["field-types/"+typ].Composition; a != nil {
		return *a
	}
	return SettingAccess{}
}

func (c *Catalog) attribute(object, key string) (Attribute, bool) {
	attrs := c.attributes[object]
	i, ok := slices.BinarySearchFunc(attrs, key, func(a Attribute, k string) int { return strings.Compare(a.Key, k) })
	if !ok {
		return Attribute{}, false
	}
	return attrs[i], true
}

func (c *Catalog) attributePolicies(object string, a Attribute) (typed, local AttributeProtection, hasLocal bool) {
	d := c.definitions
	ft := d.Objects[object].Fields[a.Field].Type
	typed = d.Protection["field-types/"+ft].Attributes[a.Role]
	local, hasLocal = d.Protection["objects/"+object].Fields[a.Field].Attributes[a.Role]
	return
}

func (c *Catalog) AttributeAccess(object, key string) ManagerAccess {
	a, ok := c.attribute(object, key)
	if !ok {
		return ManagerAccess{}
	}
	field := c.FieldAccess(object, a.Field)
	typed, local, hasLocal := c.attributePolicies(object, a)
	visible := field.Visible && typed.Visible && (!hasLocal || local.Visible)
	return ManagerAccess{Visible: visible, Open: visible && field.Open && typed.Open && (!hasLocal || local.Open)}
}

func (c *Catalog) AttributeUse(object, key string) UseAccess {
	a, ok := c.attribute(object, key)
	if !ok {
		return UseAccess{}
	}
	use := c.FieldUse(object, a.Field)
	typed, local, _ := c.attributePolicies(object, a)
	if typed.Use != nil {
		use = use.intersect(*typed.Use)
	}
	if local.Use != nil {
		use = use.intersect(*local.Use)
	}
	return use
}

func (c *Catalog) ObjectUse(key string) ObjectUseAccess {
	if c.definitions.Objects[key].Inactive() {
		return ObjectUseAccess{}
	}
	use := c.objectPolicy(key)
	if use.ServiceOnly {
		// Dedicated screens keep their factory links, but an instance cannot
		// introduce a new path into a service through a custom relation.
		use.ManualRelationTarget = false
		use.Navigation = false
	} else if string(c.definitions.Objects[key].Settings["showNavigation"]) == "false" {
		use.Navigation = false
	}
	return use
}

func (c *Catalog) objectPolicy(key string) ObjectUseAccess {
	if _, ok := c.definitions.Objects[key]; !ok {
		return ObjectUseAccess{}
	}
	if a := c.definitions.Protection["objects/"+key].ObjectUse; a != nil {
		return *a
	}
	return ObjectUseAccess{}
}

// A listed but closed field still has a name. An explicit restriction on its
// key wins, including for attributes whose physical names would reveal it.
func fieldKeyVisible(local, typ ManagerProtection) bool {
	allowed := SettingAccess{Visible: true}
	fallback := typ.SettingDefault
	if fallback == nil {
		fallback = &allowed
	}
	return propertyAccess(local.Settings, "/key", &allowed).Visible && propertyAccess(typ.Settings, "/key", fallback).Visible
}
