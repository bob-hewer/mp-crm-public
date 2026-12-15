package metadata

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/records/identity"
)

// GeneralRoleKey is available before installation seeds the corresponding record.
const GeneralRoleKey = "general"

// RoleKeys associates stable keys in ACL files with immutable record identities.
// The caller supplies one snapshot for the whole metadata compilation.
type RoleKeys map[string]string

type roleKeyIndex struct {
	byKey RoleKeys
	byID  map[string]string
}

func indexRoleKeys(roles RoleKeys) (roleKeyIndex, error) {
	out := roleKeyIndex{
		byKey: RoleKeys{GeneralRoleKey: GeneralRoleID},
		byID:  map[string]string{GeneralRoleID: GeneralRoleKey},
	}
	for _, key := range slices.Sorted(maps.Keys(roles)) {
		id := roles[key]
		if !ValidRoleKey(key) || !identity.Valid(id) {
			return roleKeyIndex{}, fmt.Errorf("invalid role reference %q: %q", key, id)
		}
		if prior := out.byID[id]; prior != "" && prior != key || key == GeneralRoleKey && id != GeneralRoleID {
			return roleKeyIndex{}, fmt.Errorf("conflicting role reference %q: %q", key, id)
		}
		out.byKey[key], out.byID[id] = id, key
	}
	return out, nil
}

type aclFileKind int

const (
	objectACLFile aclFileKind = iota
	resourceACLFile
)

func (kind aclFileKind) header(key string) bool {
	if kind == resourceACLFile {
		return key == "actions"
	}
	return key == "ownerField" || key == "groupField"
}

// Resolve both file layouts to the same UUID/action[/scope] grant identity
// before inheritance or tombstones are evaluated. The old header names are
// reserved role keys, so a document has exactly one interpretation.
func (roles roleKeyIndex) flattenACL(doc document, kind aclFileKind) (document, error) {
	for name := range doc {
		if name == "grants" || kind.header(name) {
			return doc, nil // the ordinary strict decoder validates the whole legacy file
		}
	}
	out, grants := document{}, document{}
	for _, key := range slices.Sorted(maps.Keys(doc)) {
		value := doc[key]
		if property, ok := strings.CutPrefix(key, "$"); ok {
			if !kind.header(property) {
				return nil, AtSourcePath("/"+escapePointer(key), fmt.Errorf("unknown ACL setting"))
			}
			out[property] = value
			continue
		}
		id := roles.byKey[key]
		if id == "" {
			return nil, fmt.Errorf("unknown ACL role key %q", key)
		}
		actions, ok := value.(document)
		if !ok {
			return nil, AtSourcePath("/"+escapePointer(key), fmt.Errorf("expected action object"))
		}
		for _, action := range slices.Sorted(maps.Keys(actions)) {
			value := actions[action]
			// A slash inside a member must not introduce a second component.
			if action == "" || strings.Contains(action, "/") {
				return nil, fmt.Errorf("invalid action %q for role %q", action, key)
			}
			if kind == resourceACLFile {
				grants[id+"/"+action] = value
				continue
			}
			scopes, ok := value.(document)
			if !ok {
				return nil, AtSourcePath("/"+escapePointer(key)+"/"+escapePointer(action), fmt.Errorf("expected scopes"))
			}
			// Validate the named action even if the scope map is empty.
			if !validGrantAction(action) {
				return nil, fmt.Errorf("invalid action %q for role %q", action, key)
			}
			for scope, body := range scopes {
				// The strict grant decoder checks the complete key, including
				// delimiters and the supported scopes, before applying this value.
				grants[id+"/"+action+"/"+scope] = body
			}
		}
	}
	if len(grants) > 0 {
		out["grants"] = grants
	}
	return out, nil
}

// Convert the selected full grants and any object-header changes into the
// role-keyed representation written to an object ACL file.
func (roles roleKeyIndex) groupObjectACL(diff document) (document, error) {
	out := document{}
	for name, value := range diff {
		if objectACLFile.header(name) {
			out["$"+name] = value
			continue
		}
		if name != "grants" {
			return nil, fmt.Errorf("invalid ACL property %q", name)
		}
		grants, ok := value.(document)
		if !ok {
			return nil, fmt.Errorf("cannot write ACL without individual grant identities")
		}
		for _, path := range slices.Sorted(maps.Keys(grants)) {
			id, operation, _ := strings.Cut(path, "/")
			key := roles.byID[id]
			if key == "" {
				return nil, fmt.Errorf("unknown key for ACL role %q", id)
			}
			actions := childDocument(out, key)
			action, scope, _ := strings.Cut(operation, "/")
			childDocument(actions, action)[scope] = grants[path]
		}
	}
	return out, nil
}

func childDocument(doc document, key string) document {
	child, ok := doc[key].(document)
	if !ok {
		child = document{}
		doc[key] = child
	}
	return child
}
