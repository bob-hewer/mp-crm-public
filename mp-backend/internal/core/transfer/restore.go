package transfer

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Keep the ordinary conflict category for callers that do not distinguish
// reasons for refusing a whole-system restore.
var (
	ErrRestoreTaskTrash      = fmt.Errorf("%w: only trashed tasks remain", records.ErrConflict)
	ErrRestoreNotEmpty       = fmt.Errorf("%w: restore target is not empty", records.ErrConflict)
	ErrRestoreAlreadyApplied = fmt.Errorf("%w: whole-system restore already applied", records.ErrConflict)
	ErrRestorePreviewStale   = fmt.Errorf("%w: restore preview no longer matches", records.ErrConflict)
)

// System transfers and additive imports have separate authority and conflict
// rules. Never infer the former from the presence of a credential section.
func (a *Archive) RestoreAvailable() bool {
	if a.sections["records:User"] == nil || a.sections["access"] == nil {
		return false
	}
	for section := range a.sections {
		kind, name, qualified := strings.Cut(section, ":")
		switch kind {
		case "entity", "records", "pipeline":
			if !metadata.ValidObjectKey(name) {
				return false
			}
		case "layout":
			object, layout, _ := strings.Cut(name, ":")
			if !metadata.ValidObjectKey(object) || !metadata.ValidResourceKey(layout) {
				return false
			}
		case "workflowDraft", "workflowAction":
			if !records.ValidID(name) {
				return false
			}
		case "credentials", "settings", "catalogs", "navigation", "instancePreferences", "access", "translations", "workflows", "preferences", "collaboration", "counters":
			if qualified {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func SectionError(code string) error {
	return entityIssues{&records.FieldError{Code: code}}
}

// A restore is consumed inside one publication transaction. Raw rows stay
// in memory only. They are never included in an API response or journal.
type RestorePlan struct {
	tags                legacyTags
	Presentation        Presentation
	AdministratorAvatar any
	administratorID     string
	Attachments         []AttachmentBinding
	TaskTimers          map[string]TaskTimer
	taskHistory         map[string]map[string]string
	AdministratorName   string
	Memberships         []records.MembershipEdit
	Contexts            map[string][]records.Ref
	Admin               map[string]map[string]map[string]bool
	Accounts            map[string]Account

	Identities map[string]string
	Sections   map[string][]byte
	ImportDefinitions
	Roles    metadata.RoleKeys
	Policies map[string]metadata.ObjectACL
	warningReport
	Count int
}

type systemPublisher interface {
	RestoreArchive(context.Context, access.Principal, string, *RestorePlan, bool) (string, error)
}

type systemRepository interface {
	InspectRestore(context.Context, access.Principal, string) error
}

func (a *Archive) restore(ctx context.Context, actor access.Principal, publisher Publisher, repo Repository, review Review, apply bool) (Review, error) {
	service, ok := publisher.(systemPublisher)
	destination, canInspect := repo.(systemRepository)
	if !ok || !canInspect {
		return Review{}, records.ErrUnavailable
	}
	if actor.KeyID != "" || !records.ValidID(actor.SubjectID) || actor.SubjectID == access.SystemUserID {
		return Review{}, records.ErrForbidden
	}
	if err := destination.InspectRestore(ctx, actor, review.Revision); err != nil {
		return Review{}, err
	}
	current := publisher.Snapshot()
	if current == nil || current.Digest() != review.Revision {
		return Review{}, ErrRestorePreviewStale
	}
	plan, err := a.prepareRestore(current, actor.SubjectID)
	if err != nil {
		return Review{}, err
	}
	revision, err := service.RestoreArchive(ctx, actor, review.Revision, plan, apply)
	if err != nil {
		return Review{}, err
	}
	review.Revision = revision
	review.Objects = append([]string{}, slices.Sorted(maps.Keys(plan.Objects))...)
	review.Catalogs = slices.Sorted(maps.Keys(plan.Catalogs))
	review.Records = plan.Count
	plan.sortLocations()
	slices.Sort(plan.Warnings)
	review.Warnings = plan.Warnings
	review.WarningDetails = plan.WarningDetails
	return review, nil
}

func (a *Archive) prepareRestore(current *metadata.Catalog, admin string) (*RestorePlan, error) {
	ids, err := a.accountIDs(admin, access.SystemUserID)
	if err != nil {
		return nil, err
	}
	plan := &RestorePlan{tags: a.tags, Identities: ids, Sections: maps.Clone(a.sections), Roles: metadata.RoleKeys{}, Policies: map[string]metadata.ObjectACL{}}
	if err = PreparePlanning(plan); err != nil {
		return nil, err
	}
	if err = plan.resolveIdentities(ids, admin); err != nil {
		return nil, err
	}
	if err = plan.tags.omitMetadata(plan.Sections); err != nil {
		return nil, err
	}
	definitions := maps.Clone(plan.Sections)
	if err = preparePipelines(definitions); err != nil {
		return nil, err
	}
	if err = plan.adaptDefinitions(current, definitions); err != nil {
		return nil, err
	}
	plan.ImportDefinitions, err = convertEntities(current, definitions, true)
	if err != nil {
		return nil, err
	}
	if err = TranslateObjects(current, plan.Objects, plan.Sections); err != nil {
		return nil, err
	}
	if err = plan.splitCatalogs(current); err != nil {
		return nil, err
	}
	if err = plan.permissions(); err != nil {
		return nil, err
	}
	return plan, nil
}

func sectionRows(sections map[string][]byte, key string) (map[string]any, error) {
	if sections[key] == nil {
		return map[string]any{}, nil
	}
	return jsonutil.ParseObject(sections[key])
}

func property(row any, key string) map[string]any {
	m, _ := row.(map[string]any)
	out, _ := m[key].(map[string]any)
	return out
}

func stringValue(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

// Match the source administrator from the account row, never from a label,
// credential or uncorroborated hint. Preserve the installation's only login.
func (a *Archive) accountIDs(admin, system string) (map[string]string, error) {
	bad := SectionError("legacy_account")
	users, err := sectionRows(a.sections, "records:User")
	if err != nil {
		return nil, bad
	}
	ids := map[string]string{}
	hasAdmin, hasSystem := false, false
	for id, row := range users {
		vals := property(row, "values")
		if !records.ValidID(id) || id == metadata.GeneralRoleID || vals["record_id"] != id {
			return nil, bad
		}
		switch {
		case vals["accountType"] == "system":
			// V1 assigns its virtual system user administrator privileges as well.
			// Only the human branch identifies the installation login.
			if hasSystem || id == admin {
				return nil, bad
			}
			ids[id], hasSystem = system, true
		case vals["isSystemAdministrator"] == true:
			if hasAdmin || id == system || vals["accountType"] == "api" {
				return nil, bad
			}
			ids[id], hasAdmin = admin, true
		default:
			if id == system || id == admin || vals["isSystemAdministrator"] != false {
				return nil, bad
			}
		}
	}
	if !hasAdmin {
		return nil, bad
	}
	roles, err := sectionRows(a.sections, "records:Role")
	if err != nil {
		return nil, bad
	}
	general := ""
	for id, row := range roles {
		vals := property(row, "values")
		if !records.ValidID(id) || vals["record_id"] != id || users[id] != nil || id == admin || id == system {
			return nil, bad
		}
		if vals["systemKey"] == "common" || vals["systemKey"] == "general" {
			if general != "" || a.hints[id] != "" && a.hints[id] != "role:"+stringValue(vals, "systemKey") {
				return nil, bad
			}
			general = id
			ids[id] = metadata.GeneralRoleID
		}
	}
	for id, h := range a.hints {
		switch h {
		case "user:administrator":
			if ids[id] != admin {
				return nil, bad
			}
		case "user:system":
			if ids[id] != system && (hasSystem || id != system) {
				return nil, bad
			}
		case "role:general", "role:common":
			if ids[id] != metadata.GeneralRoleID {
				return nil, bad
			}
		default:
			return nil, bad
		}
	}
	return ids, nil
}

// Only typed references are relocated. Free text that happens to contain
// a UUID is business data, including comments, rich text and external keys.
func rebind(row map[string]any, ids map[string]string, columns ...string) {
	for _, key := range columns {
		if dst := ids[stringValue(row, key)]; dst != "" {
			row[key] = dst
		}
	}
}

func (p *RestorePlan) resolveIdentities(ids map[string]string, admin string) error {
	for section, raw := range p.Sections {
		object, recordsSection := strings.CutPrefix(section, "records:")
		if !recordsSection && !slices.Contains([]string{"access", "credentials", "settings", "workflows", "preferences", "collaboration"}, section) {
			continue
		}
		rows, err := jsonutil.ParseObject(raw)
		if err != nil {
			return SectionError("legacy_restore")
		}
		for key, value := range rows {
			row, _ := value.(map[string]any)
			if row == nil {
				return SectionError("legacy_record")
			}
			if !recordsSection {
				if p.tags.omitSupplement(section, key, row) {
					delete(rows, key)
					continue
				}
				rebind(row, ids, "recipient", "assignee", "user_id", "source_id", "target_id", "role_id", "actor_id", "author_id", "created_by", "updated_by", "created_by_user_id", "updated_by_user_id", "owner_id", "recipient_id", "record_id", "assignee_id", "published_by")
				if row["kind"] == "record_feed" {
					rebind(property(row, "payload"), ids, "recordId")
				}
				if section == "credentials" && (row["user_id"] == admin || row["user_id"] == access.SystemUserID) {
					delete(rows, key)
				}
				continue
			}
			p.tags.removeBindings(object, row)
			ident, values, links := property(row, "identity"), property(row, "values"), property(row, "relations")
			if !records.ValidID(key) || ident["id"] != key || values["record_id"] != key || links == nil {
				return SectionError("legacy_record")
			}
			if mapped := ids[key]; mapped != "" {
				// The local administrator keeps the installation login and email.
				// The exported display name belongs to the author profile.
				if mapped == admin && object == "User" {
					p.AdministratorName = stringValue(values, "displayName")
					p.administratorID = mapped
					p.AdministratorAvatar = values["recordImage"]
				} else if values["recordImage"] != nil {
					p.Warn("legacy_attachment")
				}
				if object != "User" && object != "Role" {
					return SectionError("legacy_account")
				}
				delete(rows, key)
				continue
			}
			if key == admin || key == access.SystemUserID || key == metadata.GeneralRoleID {
				return records.ErrConflict
			}
			if object == "Role" {
				role := "role" + strings.ReplaceAll(key, "-", "")
				p.Roles[role] = key
				values["key"] = role
			}
			rebind(ident, ids, "created_by_user_id", "updated_by_user_id", "deleted_by_user_id")
			for _, edges := range links {
				list, ok := edges.([]any)
				if !ok {
					return SectionError("legacy_record")
				}
				for _, edge := range list {
					m, _ := edge.(map[string]any)
					rebind(m, ids, "target_id")
				}
			}
		}
		p.Sections[section] = entityJSON(rows)
	}
	return nil
}
