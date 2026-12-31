package transfer

import (
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type RoleDirectory interface {
	TransferRoles(context.Context, access.Principal, string) (map[string]RoleIdentity, error)
}
type RoleIdentity struct {
	Key  string `json:"key"`
	Name string `json:"name"`
}
type PortableRole struct {
	RoleIdentity
	Permissions map[string]Permission `json:"permissions"`
}
type Permission struct {
	Fields  []string                `json:"fields,omitempty"`
	Grants  []metadata.RoleGrant    `json:"grants,omitempty"`
	Section *metadata.SectionAccess `json:"section,omitempty"`
	Allowed *bool                   `json:"allowed,omitempty"`
}
type RoleChoice struct {
	Action      string              `json:"action"`
	Target      string              `json:"target,omitempty"`
	Key         string              `json:"key,omitempty"`
	Name        string              `json:"name,omitempty"`
	Permissions []string            `json:"permissions,omitzero"`
	Fields      map[string][]string `json:"fields,omitempty"`
}

// RoleChange is an internal publication command, never a client-supplied ACL.
type RoleChange struct {
	RoleIdentity
	ID         string
	Create     bool
	Definition metadata.RoleTemplate
	Policies   map[string][]metadata.RoleGrant
}

func roleError(id string) error {
	return &records.FieldError{Object: "Role", ID: id, Path: "/roles", Code: "incompatible_mapping"}
}
func (pack *Package) exportRoles(ctx context.Context, p access.Principal, repo NativeRepository, c *metadata.Catalog, req ExportRequest) error {
	if len(req.Roles) == 0 {
		return nil
	}
	directory, ok := repo.(RoleDirectory)
	if !ok {
		return records.ErrUnavailable
	}
	roles, err := directory.TransferRoles(ctx, p, c.Digest())
	if err != nil {
		return err
	}
	pack.Roles = map[string]PortableRole{}
	for _, id := range req.Roles {
		identity, exists := roles[id]
		view, found := c.InspectRole(identity.Key)
		if !exists || !found || view.RoleID != id || pack.Roles[id].Key != "" {
			return roleError(id)
		}
		items := map[string]Permission{}
		for object := range pack.Objects {
			fields, _ := c.RecordFields(object)
			for _, grant := range view.Policies[object].Grants {
				if grant.RoleID != id {
					return records.ErrInvalid
				}
				path := "/objects/" + object + "/" + grant.Action
				item := items[path]
				if grant.Action != "delete" && grant.Action != metadata.ProtectedFieldsAction {
					item.Fields = fields
				}
				item.Grants = append(item.Grants, grant)
				items[path] = item
			}
		}
		if req.IncludeResources {
			for name, section := range view.Definition.Settings {
				items["/settings/"+name] = Permission{Section: &section}
			}
			for space, resources := range map[string]map[string]map[string]bool{"admin": view.Definition.Admin, "files": view.Definition.Files} {
				for key, actions := range resources {
					if space == "admin" && key != "crm" && key != "tasks" && key != "sharedFilters" {
						continue
					}
					for action, allowed := range actions {
						if space == "files" && action == "delete" {
							continue
						}
						items["/"+space+"/"+key+"/"+action] = Permission{Allowed: &allowed}
					}
				}
			}
		}
		pack.Roles[id] = PortableRole{RoleIdentity: identity, Permissions: items}
	}
	return nil
}

func (in NativeImport) roleChanges(ctx context.Context, p access.Principal, repo NativeRepository, c *metadata.Catalog, objects map[string]json.RawMessage, out *NativeReview) ([]RoleChange, error) {
	if len(in.Roles) == 0 {
		return nil, nil
	}
	directory, ok := repo.(RoleDirectory)
	if !ok {
		return nil, records.ErrUnavailable
	}
	locals, err := directory.TransferRoles(ctx, p, out.Revision)
	if err != nil {
		return nil, err
	}
	keys := c.RoleIdentities()
	seen := map[string]bool{}
	var changes []RoleChange
	for _, source := range slices.Sorted(maps.Keys(in.Roles)) {
		role, found := in.Package.Roles[source]
		choice := in.Roles[source]
		if !found || !records.ValidID(source) {
			return nil, roleError(source)
		}
		root := Difference{Path: "/roles/" + source, Label: role.Name, Kind: "role"}
		change := RoleChange{Policies: map[string][]metadata.RoleGrant{}}
		switch choice.Action {
		case "skip":
			if choice.Target != "" {
				return nil, roleError(source)
			}
			continue
		case "create":
			change.Create = true
			change.RoleIdentity = role.RoleIdentity
			if choice.Key != "" {
				change.Key = choice.Key
			}
			if choice.Name != "" {
				change.Name = choice.Name
			}
			if choice.Target != "" || !metadata.ValidRoleKey(change.Key) || keys[change.Key] != "" || strings.TrimSpace(change.Name) == "" || utf8.RuneCountInString(change.Name) > 255 {
				return nil, roleError(source)
			}
			for _, local := range locals {
				if strings.EqualFold(strings.TrimSpace(local.Name), strings.TrimSpace(change.Name)) {
					return nil, roleError(source)
				}
			}
			change.ID = records.NewID()
			change.Definition = c.EmptyRoleDefinition()
			keys[change.Key] = change.ID
			locals[change.ID] = change.RoleIdentity
		case "merge":
			local, found := locals[choice.Target]
			current, ok := c.InspectRole(local.Key)
			if !found || !ok || current.Protected || current.RoleID != choice.Target || choice.Key != "" || choice.Name != "" {
				return nil, roleError(source)
			}
			change.ID = choice.Target
			change.RoleIdentity = local
			change.Definition = current.Definition
			root.Label = local.Name
		default:
			return nil, roleError(source)
		}
		if seen[change.ID] {
			return nil, roleError(source)
		}
		seen[change.ID] = true
		before, _ := c.EffectiveRoleDefinition(change.Key)
		if change.Create {
			before = c.EmptyRoleDefinition()
		}
		selected := choice.Permissions
		if selected == nil {
			selected = slices.Sorted(maps.Keys(role.Permissions))
		}
		processed := map[string]bool{}
		for _, key := range selected {
			item, exists := role.Permissions[key]
			path := root.Path + key
			parts := strings.Split(key, "/")
			if !exists || processed[key] || len(parts) < 3 || parts[0] != "" {
				return nil, roleError(source)
			}
			processed[key] = true
			diff := Difference{Path: path, Label: key[1:], Kind: "setting"}
			keep := in.Choices.Keep(path)
			switch parts[1] {
			case "objects":
				if len(parts) != 4 || in.Package.Objects[parts[2]] == nil || len(item.Grants) == 0 {
					return nil, roleError(source)
				}
				obj, action := parts[2], parts[3]
				if objects[obj] == nil {
					continue
				}
				policy, exists := c.ObjectACL(obj)
				if !exists || !c.ObjectUse(obj).Visible {
					return nil, roleError(source)
				}
				grants, ok := change.Policies[obj]
				if !ok {
					grants = []metadata.RoleGrant{}
					for _, g := range policy.Grants {
						if g.RoleID == change.ID {
							grants = append(grants, g)
						}
					}
				}
				merged, err := mergePermission(c, source, change.ID, obj, action, item, choice.Fields[key], grants)
				if err != nil {
					return nil, err
				}
				if reflect.DeepEqual(metadata.CanonicalACL(metadata.ObjectACL{Grants: grants}), metadata.CanonicalACL(metadata.ObjectACL{Grants: merged})) {
					continue
				}
				if !keep {
					change.Policies[obj] = merged
				}
			case "settings":
				if len(parts) != 3 || item.Section == nil {
					return nil, roleError(source)
				}
				current, ok := change.Definition.Settings[parts[2]]
				if !ok {
					return nil, roleError(source)
				}
				if reflect.DeepEqual(current, *item.Section) {
					continue
				}
				if !keep {
					change.Definition.Settings[parts[2]] = *item.Section
				}
			case "admin", "files":
				if len(parts) != 4 || item.Allowed == nil {
					return nil, roleError(source)
				}
				flags := change.Definition.Admin
				if parts[1] == "files" {
					flags = change.Definition.Files
				}
				current, ok := flags[parts[2]][parts[3]]
				if !ok {
					return nil, roleError(source)
				}
				if current == *item.Allowed {
					continue
				}
				if !keep {
					flags[parts[2]][parts[3]] = *item.Allowed
				}
			default:
				return nil, roleError(source)
			}
			root.Children = append(root.Children, diff)
		}
		for key := range choice.Fields {
			if !processed[key] || !strings.HasPrefix(key, "/objects/") {
				return nil, roleError(source)
			}
		}
		if len(root.Children) > 0 {
			out.Differences = append(out.Differences, root)
		}
		if !change.Definition.ApplySettings(before) {
			return nil, roleError(source)
		}
		if change.Create || !reflect.DeepEqual(before, change.Definition) || len(change.Policies) > 0 {
			changes = append(changes, change)
			out.Settings = append(out.Settings, "Role/"+change.Key)
		}
	}
	return changes, nil
}

// Split only the selected fields, keeping each exception paired with its
// original row scope. An unrestricted source must not open destination-only fields.
func mergePermission(c *metadata.Catalog, source, target, object, action string, item Permission, fields []string, local []metadata.RoleGrant) ([]metadata.RoleGrant, error) {
	all, _ := c.RecordFields(object)
	if action == "delete" || action == metadata.ProtectedFieldsAction {
		if fields != nil || len(item.Fields) > 0 {
			return nil, roleError(source)
		}
		all = nil
	} else if len(item.Fields) == 0 {
		return nil, roleError(source)
	}
	if fields == nil {
		fields = item.Fields
	}
	selected := map[string]bool{}
	for _, field := range fields {
		if selected[field] || !slices.Contains(item.Fields, field) || !slices.Contains(all, field) {
			return nil, roleError(source)
		}
		selected[field] = true
	}
	if len(all) > 0 && len(fields) == 0 {
		return local, nil
	}
	scopes := map[string]metadata.RoleGrant{}
	result := []metadata.RoleGrant{}
	for _, g := range local {
		if g.Action != action {
			result = append(result, g)
			continue
		}
		scopes[g.Scope] = g
	}
	seen := map[string]bool{}
	attrs := c.Attributes(object)
	for _, g := range item.Grants {
		if g.RoleID != source || g.Action != action || seen[g.Scope] {
			return nil, roleError(source)
		}
		seen[g.Scope] = true
		g.RoleID = target
		if len(fields) == len(all) {
			result = append(result, g)
			continue
		}
		prev, found := scopes[g.Scope]
		if !found {
			prev = metadata.RoleGrant{RoleID: target, Action: action, Scope: g.Scope, Fields: []string{}}
		}
		next := metadata.RoleGrant{RoleID: target, Action: action, Scope: g.Scope, Fields: []string{}, FieldAccess: map[string]metadata.AccessLevel{}, AttributeAccess: map[string]metadata.AccessLevel{}}
		for _, field := range all {
			origin := prev
			if selected[field] {
				origin = g
			}
			if origin.Fields == nil || slices.Contains(origin.Fields, field) {
				next.Fields = append(next.Fields, field)
			}
			if v, ok := origin.FieldAccess[field]; ok {
				next.FieldAccess[field] = v
			}
			for _, a := range attrs {
				if a.Field == field {
					if v, ok := origin.AttributeAccess[a.Key]; ok {
						next.AttributeAccess[a.Key] = v
					}
				}
			}
		}
		result = append(result, next)
	}
	for scope, g := range scopes {
		if !seen[scope] && len(fields) < len(all) {
			g.FieldAccess = maps.Clone(g.FieldAccess)
			if g.FieldAccess == nil {
				g.FieldAccess = map[string]metadata.AccessLevel{}
			}
			for field := range selected {
				g.FieldAccess[field] = metadata.AccessNone
			}
			result = append(result, g)
		}
	}
	return result, nil
}
