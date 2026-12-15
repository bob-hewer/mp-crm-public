package transfer

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// Installation-owned definitions are supplied by the destination factory.
// Their rows and grants are imported separately. The source must never
// replace the schema or the protection rules of an installation service.
func DestinationObject(name string) string {
	switch name {
	case "Performer":
		return "PlanningResource"
	case "TaskListFolder":
		return "TaskFolder"
	}
	return name
}

func factoryObject(name string) bool {
	name = DestinationObject(name)
	switch name {
	case "User", "Role", "Group", "Task", "TaskList", "TaskBoard", "TaskFolder", "TaskTag", "TaskType", "PlanningResource", "ResourceSection", "ResourceWorkingHours", "Booking", "Occupancy":
		return true
	}
	return false
}

func (p *RestorePlan) adaptDefinitions(current *metadata.Catalog, sections map[string][]byte) error {
	defs := current.Definitions()
	for key, raw := range sections {
		name, ok := strings.CutPrefix(key, "entity:")
		if !ok {
			continue
		}
		doc, err := jsonutil.ParseObject(raw)
		if err != nil || doc["key"] != name || doc["formatVersion"] != json.Number("2") {
			return SectionError("legacy_definition")
		}
		policy := metadata.ObjectACL{OwnerField: "createdBy", Grants: []metadata.RoleGrant{}}
		if existing, ok := current.ObjectACL(DestinationObject(name)); ok {
			policy.OwnerField, policy.GroupField = existing.OwnerField, existing.GroupField
		}
		if name == "TaskListFolder" {
			// Keep the source key until named and wildcard grants have been
			// combined. The target has no relation to the old folder owner.
			p.Policies[name] = policy
		} else if acl := property(doc, "access"); acl != nil {
			if owner := stringValue(acl, "ownerField"); owner != "" {
				policy.OwnerField = owner
			}
			policy.GroupField = stringValue(acl, "groupField")
			delete(doc, "access")
		}
		if name == "TaskList" && policy.OwnerField == "owner" {
			// The destination derives ownership from authorship and stores list members separately.
			policy.OwnerField = "createdBy"
			p.Warn("legacy_permission")
		}
		if name == DestinationObject(name) {
			p.Policies[name] = policy
		}
		if factoryObject(name) {
			if !current.HasRecordObject(DestinationObject(name)) {
				return SectionError("legacy_managed")
			}
			delete(sections, key)
			continue
		}
		for _, item := range property(doc, "relations") {
			r, _ := item.(map[string]any)
			delete(r, "targetKey") // v1 storage alias, independent of the inverse field
			if dst := stringValue(r, "target"); dst != "" {
				r["target"] = DestinationObject(dst)
			}
		}
		// V1 CRM tags carry a private owner and a color. A task tag has
		// neither and is not an allowed manager target for business objects.
		if name == "Tag" {
			delete(doc, "serviceManaged")
			if property(doc, "fields")["owner"] != nil {
				policy.OwnerField = "owner"
				p.Policies[name] = policy
			}
		}
		// Go records collect history on every object.
		if doc["feedEnabled"] == true {
			delete(doc, "feedEnabled")
		}
		if ui := property(doc, "ui"); ui != nil {
			for setting := range ui {
				switch setting {
				case "navigation":
					if nav := property(ui, "navigation"); nav != nil && nav["visible"] == nil {
						nav["visible"] = true
					}
					for k := range property(ui, "navigation") {
						if k != "visible" {
							delete(property(ui, "navigation"), k)
						}
					}
					continue
				case "icon", "color":
					continue
				case "recordViews", "globalCalendar", "recordOpening":
					// The presentation adapter reads these from the original section.
				case "recordOpenMode":
					// V1 retained this in the contract after moving all opening
					// decisions to the per-context recordOpening document.
					if ui[setting] != "page" && ui[setting] != "side_panel" {
						p.Warn("legacy_record_opening")
					}
				case "tasksEnabled":
					if ui[setting] != false {
						p.Warn("legacy_object_tasks")
					}
				case "bookingEnabled":
					if ui[setting] != false {
						p.Warn("legacy_object_booking")
					}
				case "schedule", "taskDeadlineField":
					p.Warn("legacy_object_schedule")
				default:
					p.Warn("legacy_ui_object")
				}
				delete(ui, setting)
			}
		}
		for field, info := range property(doc, "fields") {
			f, _ := info.(map[string]any)
			if f == nil {
				return SectionError("legacy_field")
			}
			if f["source"] == "system" && slices.Contains([]string{"createdAt", "updatedAt", "createdBy", "updatedBy"}, field) {
				delete(property(doc, "fields"), field)
				continue
			}
			ft, exists := defs.FieldTypes[stringValue(f, "type")]
			if !exists {
				continue
			}
			for setting, value := range property(f, "config") {
				if _, ok := ft.Settings[setting]; !ok && value == nil {
					delete(property(f, "config"), setting)
				}
			}
		}
		if err := adaptExpressions(doc); err != nil {
			return err
		}
		sections[key] = entityJSON(doc)
	}
	return nil
}

// Construct full policies rather than applying a delta to the destination's
// broad factory grants. In particular a denied grant must stay absent.
func (p *RestorePlan) permissions() error {
	rows, err := sectionRows(p.Sections, "access")
	bad := SectionError("legacy_permission")
	if err != nil {
		return bad
	}
	type rule struct{ Role, Object, Action string }
	byID := map[string]string{metadata.GeneralRoleID: metadata.GeneralRoleKey}
	for key, id := range p.Roles {
		byID[id] = key
	}
	p.Admin = map[string]map[string]map[string]bool{}
	grants := map[rule]string{}
	fields := map[rule]map[string]metadata.AccessLevel{}
	for _, token := range slices.Sorted(maps.Keys(rows)) {
		table, _, _ := strings.Cut(token, "/")
		if table != "access_role_permission" {
			if !slices.Contains([]string{"access_user_role", "access_group_member", "access_group_role"}, table) {
				return bad
			}
			continue
		}
		row, _ := rows[token].(map[string]any)
		r := rule{stringValue(row, "role_id"), stringValue(row, "object_key"), stringValue(row, "action")}
		scope, field := stringValue(row, "scope"), stringValue(row, "field_key")
		if byID[r.Role] == "" {
			return bad
		}
		if resource, admin := strings.CutPrefix(r.Object, "$admin."); admin {
			// Only capabilities with the same scope in both systems can be
			// transferred. Granular legacy grants cannot confer a wider permission.
			if field != "" || scope != "all" && scope != "denied" {
				return bad
			}
			if scope == "all" {
				p.grantAdministration(r.Role, resource, r.Action)
			}
			continue
		}
		if r.Action != "*" && !slices.Contains(legacyActions, r.Action) {
			return bad
		}
		if r.Object == "*" && (field != "" || scope != "denied" && scope != "all") {
			return bad
		}
		if _, ok := p.Policies[r.Object]; !ok && r.Object != "*" {
			if scope != "denied" {
				p.Warn("legacy_permission")
			}
			continue
		}
		if field == "" {
			if grants[r] != "" || !slices.Contains([]string{"all", "own", "group", "denied"}, scope) {
				return bad
			}
			grants[r] = scope
			continue
		}
		if r.Action != "read" && r.Action != "update" || scope != "all" && scope != "denied" {
			return bad
		}
		if r.Object == "TaskListFolder" && (field == "owner" || field == "lists") {
			// Neither field exists on TaskFolder. The forward TaskList.folder
			// relation has a different policy and must not inherit this mask.
			p.Warn("legacy_permission_folder")
			continue
		}
		field = DestinationField(r.Object, field)
		if fields[r] == nil {
			fields[r] = map[string]metadata.AccessLevel{}
		}
		if _, duplicate := fields[r][field]; duplicate {
			return bad
		}
		if scope == "all" {
			fields[r][field] = metadata.AccessAll
		} else {
			fields[r][field] = metadata.AccessNone
		}
	}
	// The v1 effective ACL used the widest matching grant. A denied rule
	// contributed no access of its own, even when it named the exact object.
	ranks := map[string]int{"own": 1, "group": 2, "all": 3}
	effective := map[rule]string{}
	for r, scope := range grants {
		if scope == "denied" {
			continue
		}
		objects := []string{r.Object}
		if r.Object == "*" {
			objects = slices.Sorted(maps.Keys(p.Policies))
		}
		actions := []string{r.Action}
		if r.Action == "*" {
			actions = legacyActions
		}
		for _, obj := range objects {
			for _, op := range actions {
				k := rule{r.Role, obj, op}
				if ranks[scope] > ranks[effective[k]] {
					effective[k] = scope
				}
			}
		}
	}
	for r, scope := range effective {
		policy := p.Policies[r.Object]
		if r.Object == "TaskListFolder" && scope != "all" {
			// Creator and owner can differ. The destination also has no
			// group relation, so neither restricted scope is equivalent.
			p.Warn("legacy_permission_folder")
			continue
		}
		if scope == "group" && policy.GroupField == "" || scope == "own" && policy.OwnerField == "" {
			p.Warn("legacy_permission")
			continue
		}
		restrictions := fields[r]
		if r.Action == "create" {
			// V1 uses the update mask for initial values too.
			restrictions = fields[rule{r.Role, r.Object, "update"}]
		}
		policy.Grants = append(policy.Grants, metadata.RoleGrant{RoleID: r.Role, Action: r.Action, Scope: scope, FieldAccess: restrictions})
		p.Policies[r.Object] = policy
	}
	if folder, exists := p.Policies["TaskListFolder"]; exists {
		target := DestinationObject("TaskListFolder")
		if _, collision := p.Policies[target]; collision {
			return bad
		}
		p.Policies[target] = folder
		delete(p.Policies, "TaskListFolder")
	}
	return nil
}

// A wildcard in v1 cannot grant an action introduced later, in particular
// protected_fields. New platform permissions require a separate decision.
var legacyActions = []string{"read", "create", "update", "archive", "restore", "delete", "relate", "assign", "read_feed", "comment", "attach"}

func (p *RestorePlan) grantAdministration(role, resource, action string) {
	if action == "read" && (resource == "crm" || resource == "tasks") {
		// V1 had separate module entry permissions. Neither is a grant
		// to administer an object or to read its records.
		p.Warn("legacy_permission_module")
		return
	}
	var supported []string
	switch resource {
	case "jobs":
		supported = []string{"read", "update"}
	case "apiKeys":
		supported = []string{"update"}
	}
	if action == "*" || !slices.Contains(supported, action) {
		// The old action set also includes operations without a native match.
		p.Warn("legacy_permission")
	}
	for _, op := range supported {
		if action != "*" && action != op {
			continue
		}
		if p.Admin[role] == nil {
			p.Admin[role] = map[string]map[string]bool{}
		}
		if p.Admin[role][resource] == nil {
			p.Admin[role][resource] = map[string]bool{}
		}
		p.Admin[role][resource][op] = true
	}
}
