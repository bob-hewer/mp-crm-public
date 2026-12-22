package metadata

import "maps"

// HasSameAdminSettings compares ownership, deletion, Kanban rules,
// protection and service field policies, including new and removed members.
// A private service field still requires administrator approval when
// publishExternal is false.
func (c *Catalog) HasSameAdminSettings(prior *Catalog) bool {
	if c == nil || prior == nil {
		return false
	}
	if !maps.Equal(c.taskFieldScopes, prior.taskFieldScopes) {
		return false
	}
	if !maps.EqualFunc(c.serviceFields, prior.serviceFields, func(a, b map[string]bool) bool { return maps.Equal(a, b) }) {
		return false
	}
	for key, object := range c.definitions.Objects {
		if string(object.Settings["kanbanColumns"]) != string(prior.definitions.Objects[key].Settings["kanbanColumns"]) {
			return false
		}
		for _, r := range ownershipRelations {
			if string(object.Settings[r.setting]) != string(prior.definitions.Objects[key].Settings[r.setting]) {
				return false
			}
		}
		if object.Deleted() != prior.ObjectDeleted(key) {
			return false
		}
	}
	for object, index := range prior.recordFields {
		if !maps.Equal(index.protected, c.recordFields[object].protected) {
			return false
		}
	}
	for object, index := range c.recordFields {
		if _, existed := prior.recordFields[object]; !existed && len(index.protected) > 0 {
			return false
		}
	}
	return true
}

// RestrictAdminSettings makes administrator-only properties read-only for
// delegated editors. Manager views are caller-owned copies.
func (v *ManagerView) RestrictAdminSettings() {
	restrict := func(props []ManagerProperty, path string) {
		for i := range props {
			if props[i].Path == path {
				props[i].Editable = false
				return
			}
		}
	}
	for i := range v.Objects {
		obj := &v.Objects[i]
		obj.OverrideSource = nil
		for j := range obj.Properties {
			property := &obj.Properties[j]
			if property.Path == "/settings/taskFieldScopes" || obj.Key == "Task" && property.Path == "/settings/kanbanColumns" {
				property.Value = nil
				property.Editable = false
			}
		}
		restrict(obj.Properties, "/settings/deleted")
		restrict(obj.Properties, "/settings/kanbanColumns")
		for _, r := range ownershipRelations {
			restrict(obj.Properties, "/settings/"+r.setting)
		}
		for j := range obj.Fields {
			obj.Fields[j].GrantActions = nil
			restrict(obj.Fields[j].Properties, "/settings/protected")
		}
	}
	for _, typ := range v.FieldTypes {
		restrict(typ.Properties, "/settings/protected")
	}
}
