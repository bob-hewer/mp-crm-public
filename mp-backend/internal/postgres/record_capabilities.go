package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

var _ records.CapabilityRepository = (*RecordRepository)(nil)

// The schema, catalog, row actions and saved views all need the same
// credential ceiling. Check the identity even for an empty object catalog.
// Individual write grants are evaluated separately for each operation.
func (t *recordTx) readWithWriteScope(object string) (bool, error) {
	if object == "" {
		if err := authorizePrincipal(t.ctx, t.Tx, t.actor, iam.RecordReadScope); err != nil {
			return false, err
		}
	} else if err := t.allow(object, "read"); err != nil {
		return false, err
	}
	if t.actor.KeyID == "" {
		return true, nil
	}
	err := authorizePrincipal(t.ctx, t.Tx, t.actor, iam.RecordWriteScope)
	if errors.Is(err, records.ErrForbidden) {
		return false, nil
	}
	return err == nil, err
}

var rowOperations = []string{"update", "assign", "relate", "archive", "delete", "restore", "purge"}

func actions(d metadata.RecordAccess, ref records.Ref, mask metadata.RowScopes, writable, trash bool) []string {
	a := []string{"read"}
	if !writable || ref.Object == "User" {
		return a
	}
	if reservationObject(ref.Object) {
		if d.Admin && (trash || ref.ID == "") {
			a = append(a, "purge")
		}
		return a
	}
	if ref.ID == "" && d.AllowsObject(ref.Object, "create") {
		a = append(a, "create")
	}
	for _, op := range rowOperations {
		if ref.ID != "" && trash != (op == "purge" || op == "restore") {
			continue
		}
		if ref.Object == "Role" && ref.ID == metadata.GeneralRoleID && (op == "delete" || op == "archive" || op == "purge") {
			continue
		}
		grant := op
		if op == "purge" {
			if !d.Admin || ref.Object == "Role" {
				continue
			}
			grant = "delete"
		}
		if d.AllowsObject(ref.Object, grant) && d.Permits(grant, mask, "") {
			a = append(a, op)
		}
	}
	return a
}

func (r *RecordRepository) ObjectCatalog(ctx context.Context, p access.Principal) (records.ObjectCatalog, error) {
	var out records.ObjectCatalog
	err := r.run(ctx, p, func(t *recordTx) error {
		write, err := t.readWithWriteScope("")
		if err != nil {
			return err
		}
		out, err = t.objectCatalog(write)
		return err
	})
	if err != nil {
		return records.ObjectCatalog{}, err
	}
	return out, nil
}

func (t *recordTx) objectCatalog(write bool) (records.ObjectCatalog, error) {
	out := records.ObjectCatalog{Revision: t.cat.Digest(), Items: []records.ObjectActions{}}
	for _, object := range slices.Sorted(t.cat.RecordObjects()) {
		use := t.cat.ObjectUse(object)
		if !use.Visible {
			continue
		}
		d, err := t.decision(object)
		if err != nil {
			return records.ObjectCatalog{}, err
		}
		if !d.AllowsObject(object, "read") {
			continue
		}
		item := records.ObjectActions{
			OpenCard: "panel", CreateCard: "dialog", OpenRelatedCard: "dialog", CreateRelatedCard: "dialog",
			OpenCalendarCard: "dialog", CreateCalendarCard: "dialog", OpenBoardCard: "dialog", CreateBoardCard: "dialog",
			Object: object, TasksEnabled: t.cat.TasksEnabled(object),
			Navigation: use.Navigation, ServiceOnly: use.ServiceOnly,
			Actions: actions(d, records.Ref{Object: object}, metadata.PotentialScopes, write, false),
		}
		item.PersonalListsOnly = object == "TaskList" && write && d.Scopes("create") == metadata.ScopePersonalList
		item.BookingEnabled = use.ManualRelationTarget && t.cat.BookingEnabled(object)
		settings := t.defs.Objects[object].Settings
		// Presentation only. Keep API v1 and relation creation grants unchanged.
		if t.actor.KeyID == "" && string(settings["allowCreateManual"]) == "false" {
			item.AllowCreateManual = new(false)
		}
		if t.actor.KeyID == "" && string(settings["allowCreateRelation"]) == "false" {
			item.AllowCreateRelation = new(false)
		}
		for key, dst := range map[string]*string{
			"label": &item.Label, "pluralLabel": &item.PluralLabel, "icon": &item.Icon, "color": &item.Color,
			"openCard": &item.OpenCard, "createCard": &item.CreateCard,
			"openRelatedCard": &item.OpenRelatedCard, "createRelatedCard": &item.CreateRelatedCard,
			"openCalendarCard": &item.OpenCalendarCard, "createCalendarCard": &item.CreateCalendarCard,
			"openBoardCard": &item.OpenBoardCard, "createBoardCard": &item.CreateBoardCard,
		} {
			if raw := settings[key]; raw != nil && t.cat.ObjectSetting(object, "/settings/"+key).Visible {
				_ = json.Unmarshal(raw, dst)
			}
		}
		for locale, text := range t.cat.Translations(object) {
			if text.Label == "" && text.PluralLabel == "" {
				continue
			}
			if item.Translations == nil {
				item.Translations = map[string]records.ObjectCaption{}
			}
			item.Translations[locale] = records.ObjectCaption{Label: text.Label, PluralLabel: text.PluralLabel}
		}
		out.Items = append(out.Items, item)
	}
	return out, nil
}

func (r *RecordRepository) Capabilities(ctx context.Context, p access.Principal, object string, ids []string, trash bool) (records.Capabilities, error) {
	var out records.Capabilities
	if len(ids) < 1 || !validRecordIDs(ids) {
		return out, records.ErrInvalid
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		d := t.decisions[object]
		plan := t.baseSelection(object)
		if trash {
			if object == "User" {
				return records.ErrForbidden
			}
			plan = t.trashSelection(object)
		}
		// A global read grant can coexist with narrower write grants. Calculate
		// all necessary scope bits in a single query without projecting fields.
		needed := d.RequiredScopes("read")
		for _, action := range rowOperations {
			needed |= d.RequiredScopes(action)
		}
		mask := t.scopeMask(object, d, needed, &plan.args, &plan)
		owned := "FALSE"
		if object == "Task" && !trash {
			// A stale root flag is not an owner. Check the same live peer
			// that protects the task in applyLifecycle, irrespective of ACLs.
			owned = "EXISTS (SELECT FROM " + taskContexts + " c JOIN " + lifecycle +
				" src ON src.id=c.context_id WHERE c.crm_root AND c.task_id=o.id AND src.deleted_at IS NULL)"
		}
		if object == "TaskBoard" && !trash && t.hasBoardOwners() {
			owned = lastTaskBoard("o", "", "")
		}
		if object == "TaskType" && !trash {
			// Match validateTaskGraph across all active references, without
			// returning the linked tasks or relying on this reader's visibility.
			if _, ok := t.cat.RelationBinding("Task", "taskType"); ok {
				owned = "EXISTS (SELECT FROM " + objectTable("Task") + " x WHERE " +
					activeKeyPredicate("Task", "x") + " x." + attr("taskTypeId") + "=o.id)"
			}
		}
		stmt := "SELECT o.id::text,coalesce(l.version,1)," + mask + "," + owned + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[]) ORDER BY o.id"
		rows, err := t.Query(ctx, stmt, plan.args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		out = records.Capabilities{Revision: t.cat.Digest(), Items: []records.RowActions{}}
		for rows.Next() {
			var item records.RowActions
			var scope metadata.RowScopes
			var hasOwner bool
			if err := rows.Scan(&item.ID, &item.Version, &scope, &hasOwner); err != nil {
				return err
			}
			item.Actions = actions(d, records.Ref{Object: object, ID: item.ID}, scope, write, trash)
			if hasOwner {
				item.Actions = slices.DeleteFunc(item.Actions, func(action string) bool { return action == "delete" || action == "archive" })
			}
			out.Items = append(out.Items, item)
		}
		return rows.Err()
	})
	if err != nil {
		return records.Capabilities{}, err
	}
	return out, nil
}

func validRecordIDs(ids []string) bool {
	if len(ids) > records.MaxRequestRecords {
		return false
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !records.ValidID(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}
