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
	overrides, err := p.bookingSources()
	if err != nil {
		return err
	}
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
		if acl := property(doc, "access"); acl != nil {
			if owner := stringValue(acl, "ownerField"); owner != "" {
				policy.OwnerField = owner
			}
			policy.GroupField = stringValue(acl, "groupField")
			delete(doc, "access")
		}
		// Expand wildcard grants before renaming the folder. Performer
		// shares a destination with resources and has no separate policy.
		if name == DestinationObject(name) || name == "TaskListFolder" {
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
		// A board can retain its own booking setting when all object UI
		// settings were reset. Preserve it without switching tasks back on.
		enabled, override := overrides[name]
		if _, present := doc["ui"]; override && !present {
			doc["ui"] = map[string]any{}
		}
		if ui := property(doc, "ui"); ui != nil {
			if override {
				ui["bookingEnabled"] = enabled
			}
			for setting := range ui {
				loc := WarningLocation{Object: name, Section: "settings", Setting: setting}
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
						p.WarnAt("legacy_record_opening", loc)
					}
				case "tasksEnabled", "bookingEnabled":
					if _, ok := ui[setting].(bool); ok {
						continue
					}
					if setting == "tasksEnabled" {
						p.WarnAt("legacy_object_tasks", loc)
					} else {
						p.WarnAt("legacy_object_booking", loc)
					}
				case "schedule", "taskDeadlineField":
					if adaptScheduleSetting(doc, ui, setting, &loc) {
						continue
					}
					p.WarnAt("legacy_object_schedule", loc)
				default:
					p.WarnAt("legacy_ui_object", loc)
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

// Go always includes the author in "own". V1 task folders and lists used
// only the owner. Check remapped identities once per restricted object and
// fail closed when granting "own" could also admit another user.
func (p *RestorePlan) taskOwnersMatchAuthors(object string) (bool, error) {
	rows, err := sectionRows(p.Sections, "records:"+object)
	if err != nil {
		return false, SectionError("legacy_record")
	}
	def, err := sectionRows(p.Sections, "entity:"+object)
	if err != nil {
		return false, SectionError("legacy_definition")
	}
	field := "owner"
	for key, raw := range property(def, "relations") {
		rel, _ := raw.(map[string]any)
		if stringValue(rel, "sourceField") == "owner" {
			field = key
		}
	}
	for _, row := range rows {
		edges, _ := property(row, "relations")[field].([]any)
		if len(edges) != 1 {
			return false, nil
		}
		edge, _ := edges[0].(map[string]any)
		owner := stringValue(edge, "target_id")
		if owner == "" || owner != stringValue(property(row, "identity"), "created_by_user_id") {
			return false, nil
		}
	}
	return true, nil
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
	// A mapped General role replaces the factory defaults, including
	// absent grants. A data-only archive has no General role to replace.
	for _, id := range p.Identities {
		if id == metadata.GeneralRoleID {
			p.Admin[id] = map[string]map[string]bool{}
			for source, actions := range legacyAdministration {
				resource := destinationAdministration(source)
				p.Admin[id][resource] = map[string]bool{}
				for _, action := range actions {
					p.Admin[id][resource][action] = false
				}
			}
			break
		}
	}
	grants := map[rule]string{}
	fields := map[rule]map[string]metadata.AccessLevel{}
	statusFields := map[rule]map[string]bool{}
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
		// In v1 a performer had its own ACL. The unified destination uses
		// only the resource policy, including its own wildcard grants.
		if r.Object == "Performer" {
			continue
		}
		if resource, admin := strings.CutPrefix(r.Object, "$admin."); admin {
			// Only capabilities with the same scope in both systems can be
			// transferred. Granular legacy grants cannot confer a wider permission.
			if field != "" || scope != "all" && scope != "denied" {
				return bad
			}
			if scope == "all" {
				p.grantAdministration(r.Role, byID[r.Role], resource, r.Action)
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
				p.WarnAt("legacy_permission_object", WarningLocation{Object: r.Object, Role: byID[r.Role], Section: "permissions", Setting: r.Action, Field: field})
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
		source := field
		field = DestinationField(r.Object, source)
		if fields[r] == nil {
			fields[r] = map[string]metadata.AccessLevel{}
		}
		if r.Object == "Task" && field == "status" {
			// A single status reveals all three v1 fields. Within this grant
			// any denied source must withhold the merged field as well.
			if statusFields[r] == nil {
				statusFields[r] = map[string]bool{}
			}
			if statusFields[r][source] || statusFields[r]["status"] || source == "status" && len(statusFields[r]) > 0 {
				return bad
			}
			statusFields[r][source] = true
			if fields[r][field] == metadata.AccessNone {
				continue
			}
		} else if _, duplicate := fields[r][field]; duplicate {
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
	ownerMatch := map[string]bool{}
	for r, scope := range effective {
		policy := p.Policies[r.Object]
		if (r.Object == "TaskListFolder" || r.Object == "TaskList") && policy.OwnerField == "owner" && scope != "all" {
			match, known := ownerMatch[r.Object]
			if !known {
				match, err = p.taskOwnersMatchAuthors(r.Object)
				if err != nil {
					return err
				}
				ownerMatch[r.Object] = match
			}
			if !match {
				p.WarnAt("legacy_permission_folder", WarningLocation{Object: r.Object, Role: byID[r.Role], Section: "permissions", Setting: r.Action})
				continue
			}
			// V1 group scope on these two objects had no group relation.
			if scope == "group" && policy.GroupField == "" {
				scope = "own"
			}
		}
		if scope == "group" && policy.GroupField == "" || scope == "own" && policy.OwnerField == "" {
			p.WarnAt("legacy_permission_scope", WarningLocation{Object: r.Object, Role: byID[r.Role], Section: "permissions", Setting: r.Action})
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

// The keys are v1 capabilities. In particular a source named "metadata"
// cannot bypass the limited set of operations mapped from settings.
var legacyAdministration = map[string][]string{
	"crm": {"read"}, "tasks": {"read"}, "audit": {"read"},
	"users": {"read"}, "roles": {"read"}, "settings": {"read"}, "sharedFilters": {"update"},
	"actions": {"read", "create", "update"}, "apiKeys": {"read", "create", "update"},
	"automations": {"read", "create", "update"}, "triggers": {"update"}, "webhooks": {"update"},
	// jobs.update intentionally follows the current queue and schedule controls.
	"jobs": {"read", "create", "update"},
}

func destinationAdministration(resource string) string {
	if resource == "settings" {
		return "metadata"
	}
	return resource
}

func (p *RestorePlan) grantAdministration(role, roleKey, resource, action string) {
	loc := WarningLocation{Role: roleKey, Section: "permissions", Setting: resource + "." + action}
	if resource == "crm" && (action == "read" || action == "*") {
		// V1 CRM entry also admitted Tasks. Native roles can change the
		// two module grants independently after conversion.
		p.grantAdministration(role, roleKey, "tasks", "read")
	}
	supported := legacyAdministration[resource]
	matched := slices.Contains(supported, action)
	if action == "*" {
		// These v1 wildcards also included writes outside the delegated read.
		matched = len(supported) > 0 && resource != "settings" && resource != "roles" && resource != "users"
	}
	if !matched {
		p.WarnAt("legacy_permission_admin", loc)
	}
	resource = destinationAdministration(resource)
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
