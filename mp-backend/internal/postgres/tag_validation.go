package postgres

import (
	"strconv"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type tagEdit struct {
	ref    records.Ref
	field  string
	create bool
	values []any
}

type tagEdits []tagEdit

// Keep the submitted order before draft normalization. The ordinary
// multi_enum codec accepts duplicate keys and folds them into one item.
func (edits *tagEdits) add(rec *records.Record, field string) {
	if field == "" || !rec.IsAssigned(field) {
		return
	}
	if values, _ := rec.Assignments()[field].([]any); len(values) > 0 {
		*edits = append(*edits, tagEdit{ref: rec.Ref(), field: field, create: rec.IsDraft(), values: values})
	}
}

func (e tagEdit) issue(i int, code string) error {
	return &records.FieldError{
		Object: e.ref.Object, ID: e.ref.ID, Field: e.field, Attribute: e.field,
		Path: "/" + e.field + "/" + strconv.Itoa(i), Code: code,
	}
}

func activeTags(catalog records.TagCatalog) map[string]bool {
	active := make(map[string]bool, len(catalog.Items))
	for _, item := range catalog.Items {
		active[item.Key] = item.Active
	}
	return active
}

// The field codec and record permissions are checked before this step.
// Edits retaining inactive or deleted tags need a trusted database baseline.
func (t *recordTx) validateTags(edits tagEdits) error {
	if len(edits) == 0 {
		return nil
	}
	catalog, err := t.tagCatalog()
	if err != nil {
		return err
	}
	active := activeTags(catalog)
	pending := map[string]tagEdits{}
	for _, edit := range edits {
		seen := make(map[string]bool, len(edit.values))
		inactive := false
		for i, raw := range edit.values {
			key, _ := raw.(string)
			enabled, exists := active[key]
			switch {
			case !exists && edit.create:
				return edit.issue(i, "unknown_option")
			case seen[key]:
				return edit.issue(i, "duplicate_option")
			case !enabled && edit.create:
				return edit.issue(i, "option_unavailable")
			}
			seen[key] = true
			inactive = inactive || !enabled
		}
		if inactive {
			pending[edit.ref.Object] = append(pending[edit.ref.Object], edit)
		}
	}
	for _, object := range sortedKeys(pending) {
		if err := t.checkInactiveTags(object, pending[object], active); err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) checkInactiveTags(object string, edits tagEdits, active map[string]bool) error {
	// A successful assignment would reveal that an unavailable key was present.
	// Require read access to that value as well as the usual update grant.
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	field := edits[0].field
	if !records.ReadableField(t.cat, t.actor, object, field) {
		return records.ErrForbidden
	}
	ids := make([]string, len(edits))
	for i, edit := range edits {
		ids[i] = edit.ref.ID
	}
	args := []any{ids}
	d := t.decisions[object]
	mask := t.scopeExpr(object, d, d.RequiredScopes("read"), &args)
	query := "SELECT o.id::text," + mask + ",o." + attr(field) + " FROM " + objectTable(object) + " o WHERE o.id=ANY($1::text[]::uuid[])"
	rows, err := t.Query(t.ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	stored := make(map[string]map[string]bool, len(edits))
	for rows.Next() {
		var id string
		var scopes metadata.RowScopes
		var values []string
		if err := rows.Scan(&id, &scopes, &values); err != nil {
			return err
		}
		if !d.Permits("read", scopes, "") {
			return records.ErrNotFound
		}
		if !d.PermitsValue("read", scopes, field, field) {
			return records.ErrForbidden
		}
		keys := make(map[string]bool, len(values))
		for _, key := range values {
			keys[key] = true
		}
		stored[id] = keys
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, edit := range edits {
		keys, found := stored[edit.ref.ID]
		if !found {
			return records.ErrNotFound
		}
		for i, raw := range edit.values {
			if key, _ := raw.(string); !active[key] && !keys[key] {
				if _, exists := active[key]; !exists {
					return edit.issue(i, "unknown_option")
				}
				return edit.issue(i, "option_unavailable")
			}
		}
	}
	return nil
}
