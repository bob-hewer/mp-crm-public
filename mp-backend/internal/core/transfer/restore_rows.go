package transfer

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type ArchiveRow struct {
	Ref                       records.Ref
	Version                   int64
	Created, Updated, Deleted *time.Time
	CreatedBy, UpdatedBy      string
	Data                      records.Input
}

type Account struct {
	Login, Email, Verifier string
	Blocked                *time.Time
}

func (p *RestorePlan) RecordRows(c *metadata.Catalog) ([]ArchiveRow, error) {
	decoder := records.NewCommandDecoder(c)
	if p.AdministratorName != "" {
		if _, err := decoder.DecodeRestoreValues(records.Ref{Object: "User"}, map[string]any{"name": p.AdministratorName}); err != nil {
			return nil, SectionError("legacy_account")
		}
	}
	p.Accounts = map[string]Account{}
	p.Contexts = map[string][]records.Ref{}
	out := []ArchiveRow{}
	for _, section := range slices.Sorted(maps.Keys(p.Sections)) {
		name, ok := strings.CutPrefix(section, "records:")
		if !ok {
			continue
		}
		obj := DestinationObject(name)
		if !c.HasRecordObject(obj) {
			return nil, SectionError("legacy_managed")
		}
		rows, err := sectionRows(p.Sections, section)
		if err != nil {
			return nil, SectionError("legacy_record")
		}
		def, err := sectionRows(p.Sections, "entity:"+name)
		if err != nil {
			return nil, SectionError("legacy_definition")
		}
		pipeline, err := pipelineForRows(name, p.Sections)
		if err != nil {
			return nil, err
		}
		for _, id := range slices.Sorted(maps.Keys(rows)) {
			row := rows[id]
			ref := records.Ref{Object: obj, ID: id}
			var info struct {
				Version   int64
				Created   *time.Time `json:"created_at"`
				Updated   *time.Time `json:"updated_at"`
				Deleted   *time.Time `json:"deleted_at"`
				CreatedBy string     `json:"created_by_user_id"`
				UpdatedBy string     `json:"updated_by_user_id"`
			}
			if !records.ValidID(id) || json.Unmarshal(entityJSON(property(row, "identity")), &info) != nil || info.Version < 0 {
				return nil, SectionError("legacy_record")
			}
			values, links := property(row, "values"), property(row, "relations")
			delete(values, "record_id")
			if err := pipeline.convertValues(values); err != nil {
				return nil, err
			}
			if err := p.systemValues(name, id, values); err != nil {
				return nil, err
			}
			converted, err := p.restoreValues(c, ref, values)
			if err != nil {
				return nil, err
			}
			data, err := decoder.DecodeRestoreValues(ref, converted)
			if err != nil {
				// Limit archive diagnostics to a definition address. The original
				// record ID, submitted values and validation parameters stay local.
				var issues entityIssues
				for _, issue := range records.ValidationIssues(err) {
					issues.add(ref.Object, issue.Field, "legacy_record")
				}
				if len(issues) == 0 {
					return nil, SectionError("legacy_record")
				}
				return nil, issues
			}
			if err = p.restoreLinks(c, ref, name, property(def, "relations"), links, data.Relations); err != nil {
				return nil, err
			}
			out = append(out, ArchiveRow{ref, max(info.Version, 1), info.Created, info.Updated, info.Deleted, info.CreatedBy, info.UpdatedBy, data})
		}
	}
	if err := p.accessRows(); err != nil {
		return nil, err
	}
	if err := p.archiveAttachments(c, out); err != nil {
		return nil, err
	}
	// Count the final rows, including native boards and types produced
	// from settings, excluding the existing installation identities.
	p.Count = len(out)
	return out, nil
}

func moveValue(m map[string]any, from, to string) {
	v, ok := m[from]
	if ok && m[to] == nil {
		m[to] = v
		delete(m, from)
	}
}

func (p *RestorePlan) systemValues(name, id string, v map[string]any) error {
	switch name {
	case "User":
		// Native avatars are personal. Only the current administrator can
		// restore their own avatar, handled while mapping that identity.
		if v["recordImage"] != nil {
			p.Warn("legacy_attachment")
		}
		delete(v, "recordImage")
		if v["accountType"] != "human" && v["accountType"] != "user" && v["accountType"] != "api" {
			return SectionError("legacy_account")
		}
		a := Account{Email: stringValue(v, "email"), Login: stringValue(v, "username")}
		if a.Login == "" {
			a.Login = a.Email
		}
		if json.Unmarshal(entityJSON(v["blockedAt"]), &a.Blocked) != nil {
			return SectionError("legacy_account")
		}
		moveValue(v, "displayName", "name")
		v["login"] = a.Login
		if v["accountType"] == "api" {
			v["userType"] = "api"
		} else {
			v["userType"] = "user"
			p.Accounts[id] = a
		}
		for _, k := range []string{"isSystemAdministrator", "username", "blockedAt", "credentialVersion", "accountType", "email"} {
			delete(v, k)
		}
	case "Role", "Group":
		if v["disabled"] == true {
			return SectionError("legacy_permission")
		}
		delete(v, "disabled")
		delete(v, "systemKey")
	case "TaskList":
		moveValue(v, "isPrivate", "private")
	case "Task":
		// The native completion time and root flag retain their v1 keys.
		// The two remaining workflow flags are historical values only.
		if v["taskOutcome"] != nil && TaskOutcomeStatus(stringValue(v, "taskOutcome")) == "" {
			return SectionError("legacy_record")
		}
		if v["status"] == nil {
			v["status"] = backlogStatus(v)
		}
		moveValue(v, "workflowStatus", "importedWorkflowStatus")
		moveValue(v, "rollUpDueDate", "importedRollUpDueDate")
		moveValue(v, "dueAt", "deadline")
		delete(v, "taskOutcome")
		delete(v, "completed")
		description := v["descriptionMarkdown"]
		delete(v, "descriptionMarkdown")
		if text, ok := v["description"].(string); ok && description == nil {
			description = text
		}
		if description != nil {
			root, err := TaskDescriptionRoot(description)
			if err != nil {
				return SectionError("legacy_record")
			}
			v["description"] = root
		}
		fallthrough
	case "Booking", "Occupancy":
		moveValue(v, "startAt", "start")
		moveValue(v, "scheduledEndAt", "end")
	case "Performer", "PlanningResource":
		if v["kind"] == nil && name == "Performer" {
			v["kind"] = "person"
		} else if v["kind"] == nil {
			v["kind"] = "equipment"
		}
		if v["capacity"] == nil {
			v["capacity"] = json.Number("1")
		}
	}
	return nil
}

// TaskDescriptionRoot keeps v1 Markdown literal. Both the row and history
// adapters expect a bare document root and add the version during validation.
func TaskDescriptionRoot(value any) (map[string]any, error) {
	text, ok := value.(string)
	if !ok {
		return nil, document.ErrInvalid
	}
	doc, err := document.FromPlainText(text)
	if err != nil {
		return nil, err
	}
	return jsonutil.ParseObject(entityJSON(doc.Doc))
}

func (p *RestorePlan) restoreValues(c *metadata.Catalog, ref records.Ref, values map[string]any) (map[string]any, error) {
	columns := map[string]legacyColumn{}
	attachments := map[string]any{}
	bad := SectionError("legacy_record")
	for key, v := range values {
		if key == "tags" {
			delete(values, key)
			continue
		}
		f, t, ok := c.RecordField(ref.Object, key)
		if !ok {
			if !factoryObject(ref.Object) {
				return nil, bad
			}
			if v != nil && v != false && v != "" {
				p.Warn("legacy_field")
			}
			delete(values, key)
			continue
		}
		if f.IsCredential() || t.Relation != "" {
			return nil, bad
		}
		if f.Type == "attachments" || f.Type == "image" {
			// Only a complete restore can resolve the source IDs against
			// collaboration rows. Partial imports still reject these IDs.
			attachments[key] = v
			delete(values, key)
			continue
		}
		if f.Type == "expression" || f.Type == "lookup" || f.Type == "rollup" {
			delete(values, key) // the new catalog owns the calculation and its cache
			continue
		}
		col := legacyColumn{typ: f.Type}
		if f.Type == "currency" {
			_ = json.Unmarshal(f.Settings["currency"], &col.currency)
		}
		columns[key] = col
	}
	result, err := (valuePlan{columns: columns}).convertValues(values)
	if err != nil {
		return nil, bad
	}
	maps.Copy(result, attachments)
	return result, nil
}

func (p *RestorePlan) restoreLinks(c *metadata.Catalog, ref records.Ref, source string, defs, edges map[string]any, out map[string][]records.Ref) error {
	for alias, raw := range edges {
		field := alias
		if d, ok := defs[alias].(map[string]any); ok {
			field = stringValue(d, "sourceField")
		}
		field = DestinationField(source, field)
		targets := c.RelationTargets(ref.Object, field)
		list, ok := raw.([]any)
		if !ok {
			return SectionError("legacy_relation")
		}
		if source == "Task" && field == "contexts" {
			for _, edge := range list {
				cols, _ := edge.(map[string]any)
				typ, id := DestinationObject(stringValue(cols, "target_object_id")), stringValue(cols, "target_id")
				if !records.ValidID(id) || cols["source_id"] != ref.ID || !c.ObjectUse(typ).ManualRelationTarget || factoryObject(typ) {
					return SectionError("legacy_relation")
				}
				p.Contexts[ref.ID] = append(p.Contexts[ref.ID], records.Ref{Object: typ, ID: id})
			}
			continue
		}
		if len(targets) == 0 && factoryObject(source) {
			if len(list) > 0 {
				p.Warn("legacy_field")
			}
			continue
		}
		for _, edge := range list {
			cols, _ := edge.(map[string]any)
			to := stringValue(cols, "target_id")
			typ := DestinationObject(stringValue(cols, "target_object_id"))
			if len(targets) == 1 && typ == "" {
				typ = targets[0]
			}
			if !records.ValidID(to) || cols["source_id"] != ref.ID || !slices.Contains(targets, typ) {
				return SectionError("legacy_relation")
			}
			out[field] = append(out[field], records.Ref{Object: typ, ID: to})
		}
	}
	return nil
}

func (p *RestorePlan) accessRows() error {
	p.Memberships = nil
	bindings, err := sectionRows(p.Sections, "access")
	if err != nil {
		return SectionError("legacy_permission")
	}
	for token, raw := range bindings {
		table, _, _ := strings.Cut(token, "/")
		row, _ := raw.(map[string]any)
		source, target, field := "Group", "User", "users"
		switch table {
		case "access_group_member":
		case "access_user_role":
			source, target, field = "User", "Role", "roles"
		case "access_group_role":
			target, field = "Role", "roles"
		case "access_role_permission":
			continue
		default:
			return SectionError("legacy_permission")
		}
		p.Memberships = append(p.Memberships, records.MembershipEdit{Anchor: records.Ref{Object: source, ID: stringValue(row, "source_id")}, Field: field, Target: records.Ref{Object: target, ID: stringValue(row, "target_id")}, Add: true})
	}
	credentials, err := sectionRows(p.Sections, "credentials")
	if err != nil {
		return SectionError("legacy_account")
	}
	for token, raw := range credentials {
		row, _ := raw.(map[string]any)
		id := stringValue(row, "user_id")
		a, ok := p.Accounts[id]
		if !ok || a.Verifier != "" || !strings.HasPrefix(token, "auth_credential/") {
			return SectionError("legacy_account")
		}
		a.Verifier = stringValue(row, "password_hash")
		p.Accounts[id] = a
	}
	return nil
}

// DestinationField translates factory keys before validating a layout,
// a history entry or a record link against the destination catalog.
func DestinationField(source, field string) string {
	switch source + "." + field {
	case "Performer.wipLimit":
		return "taskWipLimit"
	case "User.displayName":
		return "name"
	case "User.username":
		return "login"
	case "User.accountType":
		return "userType"
	case "Task.completed", "Task.taskOutcome", "Task.stageId":
		return "status"
	case "Task.workflowStatus":
		return "importedWorkflowStatus"
	case "Task.rollUpDueDate":
		return "importedRollUpDueDate"
	case "Task.descriptionMarkdown":
		return "description"
	case "Task.parent":
		return "parentTask"
	case "Task.lists":
		return "list"
	case "Task.dueAt":
		return "deadline"
	case "Task.typeId":
		return "taskType"
	case "Task.boardId":
		return "board"
	case "TaskList.isPrivate":
		return "private"
	case "Booking.responsible":
		return "performer"
	case "Occupancy.performer":
		return "resource"
	case "Booking.startAt", "Occupancy.startAt", "Task.startAt":
		return "start"
	case "Booking.scheduledEndAt", "Occupancy.scheduledEndAt", "Task.scheduledEndAt":
		return "end"
	}
	return field
}
