package postgres

import (
	"bytes"
	"encoding/json"
	"maps"
	"path"
	"reflect"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

// Difference paths identify logical members only. Package input cannot name a
// table, select a destination or supply a physical SQL column.
func documentChoice(node *transfer.Difference, choices transfer.Choices, old, remote any) any {
	before, bok := old.(map[string]any)
	after, aok := remote.(map[string]any)
	if bok && aok {
		result := maps.Clone(after)
		keys := maps.Clone(before)
		maps.Copy(keys, after)
		for _, name := range sortedKeys(keys) {
			_, was := before[name]
			_, found := after[name]
			if was == found && reflect.DeepEqual(before[name], after[name]) {
				continue
			}
			child := transfer.Difference{Path: node.Path + "/" + name, Label: name, Kind: "setting"}
			if node.Label == "fields" {
				child.Kind = "field"
			}
			value := documentChoice(&child, choices, before[name], after[name])
			if value != nil || choices.Keep(child.Path) && was || !choices.Keep(child.Path) && found {
				result[name] = value
			} else {
				delete(result, name)
			}
			node.Children = append(node.Children, child)
		}
		return result
	}
	if choices.Keep(node.Path) {
		return old
	}
	return remote
}

func mergeSystemDocuments(c, incoming *metadata.Catalog, local, remote metadata.Documents, choices transfer.Choices) (metadata.Documents, []transfer.Difference, error) {
	result := maps.Clone(remote)
	var changes []transfer.Difference
	// Technical keys match the ACL documents across installations. Prefer
	// the destination UUID for a collision and the package UUID for new roles.
	roles := incoming.RoleIdentities()
	maps.Copy(roles, c.RoleIdentities())
	all := maps.Clone(local)
	maps.Copy(all, remote)
	for _, file := range sortedKeys(all) {
		if bytes.Equal(local[file], remote[file]) {
			continue
		}
		key := strings.TrimSuffix(path.Base(file), ".json")
		node := transfer.Difference{Path: "/settings/" + strings.TrimSuffix(file, ".json"), Label: key, Kind: "setting"}
		switch path.Dir(file) {
		case "definition/objects":
			node.Path, node.Kind = "/objects/"+key, "object"
		case "definition/catalogs":
			node.Path, node.Kind = "/catalogs/"+key, "catalog"
		case "acl/roles":
			node.Path, node.Kind = "/roles/"+roles[key], "role"
		case "acl/objects":
			node.Path = "/objects/" + key + "/permissions"
		}
		prev := map[string]any{}
		var format int
		var revision uint16
		var err error
		if local[file] != nil {
			prev, format, revision, err = metadata.DecodeSourceFile(file, local[file])
			if err != nil {
				return nil, nil, err
			}
		} else if !strings.HasPrefix(file, "acl/") {
			continue
		}
		offered := map[string]any{}
		if raw := remote[file]; raw != nil {
			offered, format, revision, err = metadata.DecodeSourceFile(file, raw)
			if err != nil {
				return nil, nil, err
			}
		}
		if reflect.DeepEqual(prev, offered) {
			continue
		}
		before := maps.Clone(prev)
		after := maps.Clone(offered)
		selected := map[string]any{}
		if section := path.Dir(file); section == "acl/objects" || section == "acl/admin" || section == "acl/files" {
			// Resolve ACL members under their role's node. Permissions for one
			// role span many object and resource documents in PostgreSQL.
			for _, role := range sortedKeys(roles) {
				old, had := prev[role]
				incoming, has := offered[role]
				if had == has && reflect.DeepEqual(old, incoming) {
					continue
				}
				id := roles[role]
				roleNode := transfer.Difference{Path: "/roles/" + id, Kind: "role", Label: role}
				permission := transfer.Difference{Path: roleNode.Path + "/permissions/" + strings.TrimPrefix(section, "acl/") + "/" + key, Kind: "setting", Label: key}
				value := documentChoice(&permission, choices, old, incoming)
				if value != nil || choices.Keep(permission.Path) && had || !choices.Keep(permission.Path) && has {
					selected[role] = value
				}
				delete(before, role)
				delete(after, role)
				roleNode.Children = []transfer.Difference{permission}
				appendSystemDifference(&changes, roleNode)
			}
		}
		merged := documentChoice(&node, choices, before, after).(map[string]any)
		maps.Copy(merged, selected)
		if len(merged) == 0 && local[file] == nil {
			delete(result, file)
		} else if !reflect.DeepEqual(offered, merged) {
			result[file], err = metadata.CanonicalDocument(merged, format, int(revision))
			if err != nil {
				return nil, nil, err
			}
		}
		if len(node.Children) > 0 {
			appendSystemDifference(&changes, node)
		}
	}
	return result, changes, nil
}

func systemRecordPath(object, id string) string {
	if object == "Role" {
		return "/roles/" + id
	}
	return "/objects/" + object + "/records/" + id
}

func fieldColumns(c *metadata.Catalog, key string) map[string]string {
	columns := map[string]string{}
	for _, attr := range c.Attributes(key) {
		columns[schema.AttributeColumn(attr.Key)] = attr.Field
		if calc, ok := c.Computation(key, attr.Field); ok && calc.Stored && calc.Mode != "sync" {
			columns[schema.SnapshotColumn(attr.Field)] = attr.Field
		}
	}
	return columns
}

// Preserve related rows by their declared owner. In particular a retained
// user keeps its password verifier and preferences, and a retained record
// keeps its version, history and discussion, not merely its scalar values.
func retainRows(local, incoming []systemRow, keep func(systemRow) bool) []systemRow {
	result := []systemRow{}
	for _, row := range incoming {
		if !keep(row) {
			result = append(result, row)
		}
	}
	for _, row := range local {
		if keep(row) {
			result = append(result, row)
		}
	}
	return result
}

func (data *systemSnapshot) chooseRows(active *metadata.Catalog, local systemSnapshot, choices transfer.Choices) error {
	if len(choices) == 0 {
		return nil
	}
	data.Tables = maps.Clone(data.Tables)
	keep := map[string]bool{}
	for _, row := range local.Tables[systemIdentityTable] {
		id, key := row.text("id"), row.text("object_key")
		keep[id] = choices.Keep(systemRecordPath(key, id))
	}
	roles := active.RoleIdentities()
	roleMap := map[string]string{}
	for _, row := range data.Tables[systemObject("Role")] {
		id, key := row.text("id"), row.text(schema.AttributeColumn("key"))
		localID := roles[key]
		if localID == "" {
			localID = id
		}
		roleMap[id] = localID
		if choices.Keep(systemRecordPath("Role", localID)) {
			keep[id] = true
		}
	}
	for key := range active.Definitions().Objects {
		name := systemObject(key)
		existing := rowsByID(local.Tables[name])
		columns := fieldColumns(active, key)
		changed := retainRows(local.Tables[name], data.Tables[name], func(row systemRow) bool { return keep[row.text("id")] })
		source := rowsByID(data.Tables[name])
		for i, row := range changed {
			id := row.text("id")
			if existing[id] == nil || source[id] == nil {
				continue
			}
			updated := maps.Clone(row)
			for col, field := range columns {
				path := systemRecordPath(key, id) + "/fields/" + field
				if choices.Keep(path) {
					updated[col] = existing[id][col]
				} else if val, ok := source[id][col]; ok {
					updated[col] = val
				}
			}
			if key == "Task" {
				// A reminder, recurrence and digest belong to the task state
				// that was calculated from this exact set of schedule inputs.
				schedule := source[id]
				if choices.Keep(systemRecordPath(key, id) + "/settings/schedule") {
					schedule = existing[id]
				}
				for col, field := range columns {
					if slices.Contains(taskScheduleFields, field) && !bytes.Equal(updated[col], schedule[col]) {
						return systemError("schedule")
					}
				}
			}
			changed[i] = updated
		}
		if data.Tables[name] != nil || choices.Keep("/objects/"+key) {
			data.Tables[name] = changed
		}
	}
	localOwners, incomingOwners := systemOwners(rowsByID(local.Tables[systemIdentityTable])), systemOwners(rowsByID(data.Tables[systemIdentityTable]))
	for _, name := range []string{systemIdentityTable, lifecycle} {
		data.Tables[name] = retainRows(local.Tables[name], data.Tables[name], func(row systemRow) bool { return keep[row.text("id")] })
	}
	for _, name := range systemPrivateTables {
		if name == lifecycle || name == transferHistory {
			continue
		}
		retain := func(snapshot systemSnapshot, owners systemOwners, keep bool, result []systemRow) []systemRow {
			for _, row := range snapshot.Tables[name] {
				setting := owners.setting(name, row)
				if setting.object == "Role" && roleMap[setting.record] != "" {
					setting.record = roleMap[setting.record]
				}
				if choices.Keep(setting.path()) == keep {
					result = append(result, row)
				}
			}
			return result
		}
		data.Tables[name] = retain(local, localOwners, true, retain(*data, incomingOwners, false, []systemRow{}))
	}
	// Retaining a role must not resurrect a replaced account or transfer
	// membership by login. Attribute an orphaned audit reference to the
	// system identity and leave the original actor in the historical event.
	surviving := rowsByID(data.Tables[systemIdentityTable])
	for i, row := range data.Tables[systemObject("Role")] {
		if !keep[row.text("id")] {
			continue
		}
		row = maps.Clone(row)
		for _, key := range []string{"createdById", "updatedById"} {
			column := schema.AttributeColumn(key)
			if id := row.text(column); id != "" && surviving[id] == nil {
				row[column], _ = json.Marshal(iam.SystemUserID)
			}
		}
		data.Tables[systemObject("Role")][i] = row
	}
	for name := range local.Tables {
		if !strings.HasPrefix(name, "mpcrm_data.rel_") {
			continue
		}
		edges := retainRows(local.Tables[name], data.Tables[name], func(row systemRow) bool {
			return keep[row.text("source_id")] || name == "mpcrm_data."+schema.RelationTable("Group", "roles") && keep[row.text("target_id")]
		})
		if name == "mpcrm_data."+schema.RelationTable("Role", "users") || name == "mpcrm_data."+schema.RelationTable("Group", "roles") {
			edges = slices.DeleteFunc(edges, func(row systemRow) bool {
				return surviving[row.text("source_id")] == nil || surviving[row.text("target_id")] == nil
			})
		}
		if data.Tables[name] != nil || len(edges) > 0 {
			data.Tables[name] = edges
		}
	}
	return nil
}

func (s *systemSnapshot) alignModel(c *metadata.Catalog, local systemSnapshot, choices transfer.Choices) error {
	if len(choices) == 0 {
		return nil
	}
	model, err := schema.Project(c)
	if err != nil {
		return err
	}
	s.Archives = maps.Clone(s.Archives)
	if s.Archives == nil {
		s.Archives = map[string]map[string]string{}
	}
	for object := range s.Archives {
		if choices.Keep(archiveChoice(object).path()) {
			delete(s.Archives, object)
		}
	}
	for object, columns := range local.Archives {
		if choices.Keep(archiveChoice(object).path()) {
			s.Archives[object] = columns
		}
	}
	s.Retired = slices.DeleteFunc(slices.Clone(s.Retired), func(target metadata.PurgeTarget) bool {
		return choices.Keep(retiredChoice(target).Path)
	})
	for _, target := range local.Retired {
		if choices.Keep(retiredChoice(target).Path) {
			s.Retired = append(s.Retired, target)
		}
	}
	if err := s.includeHistory(&model); err != nil {
		return err
	}
	for table, columns := range model.Tables {
		name := "mpcrm_data." + table
		if s.Tables[name] == nil {
			s.Tables[name] = slices.Clone(local.Tables[name])
		}
		if s.Tables[name] == nil {
			return systemError("dependency")
		}
		s.Tables[name] = slices.Clone(s.Tables[name])
		for i, original := range s.Tables[name] {
			row := maps.Clone(original)
			s.Tables[name][i] = row
			for col := range columns {
				if row[col] == nil {
					row[col] = json.RawMessage("null")
				}
			}
			for col := range row {
				if col != "id" && columns[col] == "" {
					delete(row, col)
				}
			}
		}
	}
	return nil
}

func appendSystemDifference(items *[]transfer.Difference, change transfer.Difference) {
	for i, node := range *items {
		if node.Path == change.Path {
			for _, child := range change.Children {
				appendSystemDifference(&(*items)[i].Children, child)
			}
			return
		}
	}
	*items = append(*items, change)
}
