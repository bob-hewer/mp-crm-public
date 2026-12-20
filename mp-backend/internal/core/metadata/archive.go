package metadata

import (
	"fmt"
	"maps"
	"slices"
)

func (o Object) Archived() bool { return string(o.Settings["archived"]) == "true" }
func (o Object) Deleted() bool  { return string(o.Settings["deleted"]) == "true" }
func (o Object) Inactive() bool { return o.Archived() || o.Deleted() }

func (c *Catalog) ObjectDeleted(key string) bool { return c.definitions.Objects[key].Deleted() }

func (o Object) inactivePath() string {
	if o.Deleted() {
		return "/settings/deleted"
	}
	return "/settings/archived"
}

func (f Field) Inactive() bool {
	return string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true"
}

// Both archive and deletion retain storage and authoring identities. Only
// archive is reversible. Links must stay usable from both endpoints.
func (c *Catalog) validateArchives() error {
	for _, object := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		o := c.definitions.Objects[object]
		if o.Inactive() && (object == "User" || object == "Role" || object == "Group") {
			return AtObjectSource(object, AtSourcePath(o.inactivePath(), ErrChangeForbidden))
		}
		if o.Archived() && o.Deleted() {
			return AtObjectSource(object, AtSourcePath("/settings/deleted", ErrInvalidChange))
		}
		for _, field := range slices.Sorted(maps.Keys(o.Relations)) {
			if isAuditField(field) {
				continue
			}
			f := o.Fields[field]
			if o.Inactive() {
				return archiveDependency(object, o.inactivePath())
			}
			if f.Inactive() {
				binding, _ := c.RelationBinding(object, field)
				if binding.Reversed || binding.InverseField != "" || binding.inverses != nil || o.Relations[field].CascadeDelete {
					return archiveDependency(object, SourcePointer("fields", field, "settings", "archived"))
				}
			}
			for _, target := range o.Relations[field].Targets {
				if other := c.definitions.Objects[target]; other.Inactive() {
					return archiveDependency(target, other.inactivePath())
				}
			}
		}
	}
	return nil
}

func archiveDependency(object, path string) error {
	return AtObjectSource(object, AtSourcePath(path, InvalidSetting("archive_dependency", nil, fmt.Errorf("%w: archive requires an independent member", ErrInvalidChange))))
}

// Remove inactive members from the record index only after compiling their
// declarations. This preserves the physical result types on replay while
// excluding them from active generators, rules, defaults and write plans.
func (c *Catalog) indexActiveMembers() {
	for object, index := range c.recordFields {
		o := c.definitions.Objects[object]
		if o.Inactive() {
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
	if !p.Valid() || !c.installationObjects[p.Object] || c.ObjectDeleted(p.Object) {
		return false
	}
	o := c.definitions.Objects[p.Object]
	if p.Field == "" {
		return o.Archived()
	}
	return string(o.Fields[p.Field].Settings["archived"]) == "true"
}
