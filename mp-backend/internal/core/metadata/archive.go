package metadata

import (
	"fmt"
	"maps"
	"slices"
)

func (o Object) Archived() bool { return string(o.Settings["archived"]) == "true" }
func (f Field) Inactive() bool {
	return string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true"
}

// Archive is a reversible change in availability. Storage and authoring
// identities remain in the catalog. Only a separate operator action may
// remove them. Cross-object links must stay usable from both endpoints.
func (c *Catalog) validateArchives() error {
	for _, object := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		o := c.definitions.Objects[object]
		if o.Archived() && (object == "User" || object == "Role" || object == "Group") {
			return AtObjectSource(object, AtSourcePath("/settings/archived", ErrChangeForbidden))
		}
		for _, field := range slices.Sorted(maps.Keys(o.Relations)) {
			if isAuditField(field) {
				continue
			}
			f := o.Fields[field]
			if o.Archived() {
				return archiveDependency(object, "/settings/archived")
			}
			if f.Inactive() {
				binding, _ := c.RelationBinding(object, field)
				if binding.Reversed || binding.InverseField != "" || o.Relations[field].CascadeDelete {
					return archiveDependency(object, SourcePointer("fields", field, "settings", "archived"))
				}
			}
			for _, target := range o.Relations[field].Targets {
				if c.definitions.Objects[target].Archived() {
					return archiveDependency(target, "/settings/archived")
				}
			}
		}
	}
	return nil
}

func archiveDependency(object, path string) error {
	return AtObjectSource(object, AtSourcePath(path, InvalidSetting("archive_dependency", nil, fmt.Errorf("%w: archive requires an independent member", ErrInvalidChange))))
}

// Remove archived members from the record index only after compiling their
// declarations. This preserves the physical result types on replay while
// excluding them from active generators, rules, defaults and write plans.
func (c *Catalog) indexActiveMembers() {
	for object, index := range c.recordFields {
		o := c.definitions.Objects[object]
		if o.Archived() {
			delete(c.recordFields, object)
			continue
		}
		index.keys = slices.DeleteFunc(index.keys, func(key string) bool { return o.Fields[key].Inactive() })
		for key, field := range index.input {
			if o.Fields[field].Inactive() {
				delete(index.input, key)
			}
		}
		c.recordFields[object] = index
	}
}

// PurgeTarget identifies an archived installation member. An empty field
// names the whole object. Only the operator command builds this request.
type PurgeTarget struct {
	Object string `json:"object"`
	Field  string `json:"field,omitempty"`
}

func (p PurgeTarget) Valid() bool {
	return ValidObjectKey(p.Object) && p.Object != "User" && p.Object != "Role" && p.Object != "Group" &&
		(p.Field == "" || validIdentifier(p.Field, fieldName) && p.Field != "name" && !isAuditField(p.Field))
}
func (c *Catalog) CanPurge(p PurgeTarget) bool {
	if !p.Valid() || !c.installationObjects[p.Object] {
		return false
	}
	o := c.definitions.Objects[p.Object]
	if p.Field == "" {
		return o.Archived()
	}
	return string(o.Fields[p.Field].Settings["archived"]) == "true"
}
