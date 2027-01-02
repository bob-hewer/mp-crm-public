package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

var _ records.ViewRepository = (*RecordRepository)(nil)

func (r *RecordRepository) Views(ctx context.Context, p iam.Principal, object string) (records.ViewList, error) {
	var list records.ViewList
	err := r.run(ctx, p, func(t *recordTx) error {
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		write = write && t.supportsViews(object)
		list.CanCreatePersonal = write
		list.CanCreateShared = write && t.decisions[object].Admin
		list.Items, err = t.listViews(object, write, nil, &list.Unavailable)
		if err != nil {
			return err
		}
		prefs := records.ViewPreferences{Favorites: []string{}}
		err = t.QueryRow(ctx, "SELECT version,favorites::text[],coalesce(default_id::text,'') FROM "+viewPreferences+" WHERE object_key=$1 AND user_id=$2", object, p.SubjectID).Scan(&prefs.Version, &prefs.Favorites, &prefs.DefaultID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		// Revoked access must also hide references from preferences.
		visible := viewChoices(list.Items)
		if !visible[prefs.DefaultID] {
			prefs.DefaultID = ""
		}
		prefs.Favorites = slices.DeleteFunc(prefs.Favorites, func(id string) bool {
			_, ok := visible[id]
			return !ok
		})
		list.Preferences = prefs
		return nil
	})
	if err != nil {
		return records.ViewList{}, err
	}
	return list, nil
}

// Generated tabs already have a key. Their filter definitions are never
// standalone favorites or defaults. A smart filter can only be a favorite.
func viewChoices(items []records.SavedView) map[string]bool {
	ids := make(map[string]bool, len(items))
	for _, item := range items {
		if item.Builtin == "" {
			ids[item.ID] = !item.SmartFilter
		}
	}
	return ids
}

// Shared filter delegates can manage a predicate, never an empty tab or
// a view carrying table settings. Object read access has loaded membership.
func (t *recordTx) canEditSharedView(object string, spec records.ViewSpec) bool {
	if t.decisions[object].Admin {
		return true
	}
	if !spec.FilterOnly() {
		return false
	}
	_, human := humanPrincipal(t.actor)
	return human && t.cat.AllowsResource("admin", "sharedFilters", "update", *t.membership)
}

func (t *recordTx) listViews(object string, write bool, ids []string, unavailable *[]string) ([]records.SavedView, error) {
	stmt := "SELECT id::text,version,owner_id IS NULL,spec FROM " + savedViews + " candidate WHERE object_key=$1 AND (owner_id=$2 OR owner_id IS NULL)"
	args := []any{object, t.actor.SubjectID}
	// A later shared binding cannot replace somebody else's personal
	// predicate. Resolve precedence before checking visibility so a stale
	// personal definition blocks the tab instead of opening a broader one.
	if object == "Task" {
		stmt += " AND (owner_id IS NOT NULL OR spec->>'taskBoard' IS NULL OR NOT EXISTS (SELECT FROM " + savedViews +
			" own WHERE own.object_key=$1 AND own.owner_id=$2 AND own.spec->>'taskBoard'=candidate.spec->>'taskBoard'))"
	}
	if ids != nil {
		stmt += " AND id=ANY($3::text[]::uuid[])"
		args = append(args, ids)
	}
	rows, err := t.Query(t.ctx, stmt+" ORDER BY id", args...)
	if err != nil {
		return nil, err
	}
	var id string
	var shared bool
	var version int64
	var raw []byte
	var items []records.SavedView
	_, err = pgx.ForEachRow(rows, []any{&id, &version, &shared, &raw}, func() error {
		view := records.SavedView{ID: id, Version: version}
		if err := json.Unmarshal(raw, &view.ViewSpec); err != nil || shared != (view.Scope == records.SharedView) {
			return records.ErrUnavailable
		}
		if (view.TaskBoard != "" || view.Builtin != "") && t.actor.KeyID != "" {
			return nil
		}
		view.Editable = write && (!shared || t.canEditSharedView(object, view.ViewSpec))
		items = append(items, view)
		return nil
	})
	if err != nil {
		return nil, err
	}
	original := items
	items, err = t.visibleViews(object, items)
	if err == nil && unavailable != nil && t.actor.KeyID == "" && len(items) < len(original) {
		visible := make(map[string]bool)
		for _, item := range items {
			visible[item.ID] = true
		}
		// A generated tab would otherwise open without its filter. Return
		// only the binding and only when the source itself is readable.
		var sources []records.SavedView
		for _, item := range original {
			if !visible[item.ID] && (item.Builtin != "" || item.TaskBoard != "") {
				item.Filter, item.Sort = nil, nil
				sources = append(sources, item)
			}
		}
		allowed, err := t.visibleViews(object, sources)
		if err != nil {
			return nil, err
		}
		for _, source := range allowed {
			*unavailable = append(*unavailable, source.Builtin+source.TaskBoard)
		}
	}
	if err != nil || t.actor.KeyID == "" {
		return items, err
	}
	visible := items[:0]
	for _, view := range items {
		view.Display = nil
		view.Filter, err = t.viewTagFilter(object, view.Filter, true)
		if errors.Is(err, records.ErrInvalid) {
			// A deleted tag has no public name. Hide the whole stale view
			// instead of weakening a predicate or disclosing the stored key.
			continue
		}
		if err != nil {
			return nil, err
		}
		visible = append(visible, view)
	}
	return visible, nil
}

func (r *RecordRepository) CreateView(ctx context.Context, p iam.Principal, object string, spec records.ViewSpec) (records.SavedView, error) {
	return r.saveView(ctx, p, object, "", 0, spec)
}

func (r *RecordRepository) ReplaceView(ctx context.Context, p iam.Principal, object, id string, version int64, spec records.ViewSpec) (records.SavedView, error) {
	if !records.ValidID(id) || version < 1 {
		return records.SavedView{}, records.ErrInvalid
	}
	return r.saveView(ctx, p, object, id, version, spec)
}

func encodeViewSpec(spec records.ViewSpec) ([]byte, error) {
	data, err := json.Marshal(spec)
	if err != nil || len(data) > 65536 {
		return nil, records.ErrInvalid
	}
	return data, nil
}

func (r *RecordRepository) saveView(ctx context.Context, p iam.Principal, object, id string, version int64, spec records.ViewSpec) (records.SavedView, error) {
	input, err := encodeViewSpec(spec)
	if err != nil {
		return records.SavedView{}, err
	}
	var view records.SavedView
	err = r.runMutation(ctx, p, object, func(t *recordTx) error {
		view = records.SavedView{ID: id, Version: version, ViewSpec: spec, Editable: true}
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		if !write || spec.Scope == records.SharedView && !t.canEditSharedView(object, spec) {
			return records.ErrForbidden
		}
		shared := spec.Scope == records.SharedView
		var moving bool
		var display json.RawMessage
		if id != "" {
			kind, err := t.lockView(object, id, version)
			if err != nil {
				return err
			}
			moving = kind.shared != shared
			display = kind.display
			// The lock admits only the current owner or a shared definition.
			// Neither a delegated predicate nor an integration can change scope.
			_, human := humanPrincipal(p)
			if kind.builtin != spec.Builtin || kind.taskBoard != spec.TaskBoard || kind.smartFilter != spec.SmartFilter || moving && (kind.smartFilter || !human || !t.decisions[object].Admin) {
				return records.ErrInvalid
			}
		}
		if err := t.checkViewDisplay(object, spec); err != nil {
			return err
		}
		valid, err := t.visibleViews(object, []records.SavedView{view})
		if err != nil {
			return err
		}
		if len(valid) == 0 {
			return records.ErrInvalid
		}
		// Built-in tabs and task boards must remain unique within the
		// target scope even when the first edits arrive concurrently.
		if (spec.TaskBoard != "" || spec.Builtin != "") && (id == "" || moving) {
			var exists bool
			err := t.QueryRow(ctx, `SELECT EXISTS (SELECT FROM `+savedViews+`
 WHERE object_key=$1 AND (spec->>'taskBoard'=nullif($2,'') OR spec->>'builtin'=nullif($5,'')) AND (owner_id=$3 OR owner_id IS NULL)
 AND id IS DISTINCT FROM nullif($4,'')::uuid)`, object, spec.TaskBoard, p.SubjectID, id, spec.Builtin).Scan(&exists)
			if err != nil {
				return err
			}
			if exists {
				return records.ErrConflict
			}
		}
		data := input
		if t.actor.KeyID != "" {
			// Integrations cannot read or supply the browser display. Carry
			// the locked version forward without echoing it in the response.
			stored := spec
			stored.Display = display
			if len(spec.Filter) > 0 {
				stored.Filter, err = t.viewTagFilter(object, spec.Filter, false)
				if err != nil {
					return err
				}
				// Echo the canonical label even when the input used a translation.
				view.Filter, err = t.viewTagFilter(object, stored.Filter, true)
				if err != nil {
					return err
				}
			}
			data, err = encodeViewSpec(stored)
			if err != nil {
				return err
			}
		}
		if moving {
			// Enforce the same quota as creation in the serializable transaction.
			var owner *string
			if !shared {
				owner = &p.SubjectID
			}
			err := t.QueryRow(ctx, `UPDATE `+savedViews+` SET version=version+1,spec=$2,owner_id=$3
 WHERE id=$1 AND (SELECT count(*) FROM `+savedViews+`
 WHERE object_key=$4 AND owner_id IS NOT DISTINCT FROM $3::uuid)<$5 RETURNING version`,
				id, data, owner, object, records.MaxViewsPerScope).Scan(&view.Version)
			if errors.Is(err, pgx.ErrNoRows) {
				return records.ErrConflict
			}
			if err != nil {
				return err
			}
			// Both directions change the set of tabs available to other readers.
			return t.advanceViews(true)
		}
		if id != "" {
			if err := t.QueryRow(ctx, "UPDATE "+savedViews+" SET version=version+1,spec=$2 WHERE id=$1 RETURNING version", id, data).Scan(&view.Version); err != nil {
				return err
			}
			return t.advanceViews(spec.Scope == records.SharedView)
		}
		return t.insertView(object, &view, data)
	})
	if err != nil {
		return records.SavedView{}, err
	}
	return view, nil
}

func (t *recordTx) insertView(object string, view *records.SavedView, data []byte) error {
	var owner *string
	if view.Scope == records.PersonalView {
		owner = &t.actor.SubjectID
	}
	// The SERIALIZABLE predicate read enforces one limit across local
	// creations and incoming personal copies.
	err := t.QueryRow(t.ctx, `INSERT INTO `+savedViews+`(object_key,owner_id,version,spec)
 SELECT $1,$2,1,$3 WHERE (SELECT count(*) FROM `+savedViews+`
 WHERE object_key=$1 AND owner_id IS NOT DISTINCT FROM $2::uuid)<$4
 RETURNING id::text,version`, object, owner, data, records.MaxViewsPerScope).Scan(&view.ID, &view.Version)
	if errors.Is(err, pgx.ErrNoRows) {
		return records.ErrConflict
	}
	if err != nil {
		return err
	}
	return t.advanceViews(view.Scope == records.SharedView)
}

func (t *recordTx) advanceViews(shared bool) error {
	if shared {
		return t.advancePresentation("live.views", "")
	}
	return t.advancePresentation("live.views", t.actor.SubjectID)
}

// ShareView copies an owned definition at the displayed version. Both actors
// use the same transaction and catalog but independent membership and ACL caches.
func (r *RecordRepository) ShareView(ctx context.Context, p iam.Principal, object, id string, version int64, recipient string) error {
	if _, ok := humanPrincipal(p); !ok {
		return records.ErrForbidden
	}
	if !records.ValidID(id) || version < 1 || !records.ValidID(recipient) || recipient == p.SubjectID {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		kind, err := t.lockView(object, id, version)
		if err != nil {
			return err
		}
		if kind.shared || kind.taskBoard != "" || kind.builtin != "" {
			return records.ErrForbidden
		}
		source, err := t.listViews(object, true, []string{id}, nil)
		if err != nil {
			return err
		}
		if len(source) != 1 {
			return records.ErrNotFound
		}
		reader := newRecordTx(ctx, t.Tx, t.recordModel, iam.Principal{SubjectID: recipient}, t.rules)
		if err := reader.allow(object, "read"); err != nil {
			// A recipient's invalid credentials must never sign out the sender.
			if errors.Is(err, iam.ErrInvalidCredential) || errors.Is(err, records.ErrForbidden) {
				return records.ErrNotFound
			}
			return err
		}
		visible, err := reader.visibleViews(object, source)
		if err != nil {
			return err
		}
		if len(visible) != 1 {
			return records.ErrNotFound
		}
		// A delivered copy must only reference shared predicates the recipient can read.
		if err := reader.checkViewDisplay(object, records.ViewSpec{Display: source[0].Display, Scope: records.SharedView}); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return records.ErrNotFound
			}
			return err
		}
		view := records.SavedView{ViewSpec: source[0].ViewSpec}
		data, err := json.Marshal(view.ViewSpec)
		if err != nil {
			return err
		}
		return reader.insertView(object, &view, data)
	})
}

type viewKind struct {
	shared, smartFilter bool
	taskBoard, builtin  string
	display             json.RawMessage
}

func (t *recordTx) lockView(object, id string, version int64) (viewKind, error) {
	var kind viewKind
	var current int64
	err := t.QueryRow(t.ctx, `SELECT owner_id IS NULL, version, coalesce((spec->>'smartFilter')::boolean,false), coalesce(spec->>'taskBoard',''), coalesce(spec->>'builtin',''), spec->'display'
 FROM `+savedViews+` WHERE object_key=$1 AND id=$2 AND (owner_id=$3 OR owner_id IS NULL) FOR UPDATE`,
		object, id, t.actor.SubjectID).Scan(&kind.shared, &current, &kind.smartFilter, &kind.taskBoard, &kind.builtin, &kind.display)
	if err != nil {
		return viewKind{}, err
	}
	if (kind.builtin != "" || kind.taskBoard != "") && t.actor.KeyID != "" {
		return viewKind{}, records.ErrNotFound
	}
	if kind.shared && !t.decisions[object].Admin {
		// Check the locked definition too. A replacement could otherwise
		// remove columns or overwrite a filter hidden by field or row ACLs.
		items, err := t.listViews(object, true, []string{id}, nil)
		if err != nil {
			return viewKind{}, err
		}
		if len(items) != 1 || !items[0].Editable {
			return viewKind{}, records.ErrForbidden
		}
	}
	if version != current {
		return viewKind{}, records.ErrVersionConflict
	}
	return kind, nil
}

func (r *RecordRepository) DeleteView(ctx context.Context, p iam.Principal, object, id string, version int64) error {
	if !records.ValidID(id) || version < 1 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, object, func(t *recordTx) error {
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		if !write {
			return records.ErrForbidden
		}
		kind, err := t.lockView(object, id, version)
		if err != nil {
			return err
		}
		if _, err := t.Exec(ctx, "DELETE FROM "+savedViews+" WHERE id=$1", id); err != nil {
			return err
		}
		// Invalidate just the readers whose personal choices changed.
		_, err = t.Exec(ctx, `UPDATE `+viewPreferences+` SET version=version+1,
 favorites=array_remove(favorites,$2::uuid),default_id=nullif(default_id,$2::uuid)
 WHERE object_key=$1 AND (default_id=$2 OR $2=ANY(favorites))`, object, id)
		if err != nil {
			return err
		}
		return t.advanceViews(kind.shared)
	})
}

func (r *RecordRepository) SetViewPreferences(ctx context.Context, p iam.Principal, object string, prefs records.ViewPreferences) (records.ViewPreferences, error) {
	if err := prefs.Validate(); err != nil {
		return records.ViewPreferences{}, err
	}
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		if !write {
			return records.ErrForbidden
		}
		if prefs.DefaultID != "" || len(prefs.Favorites) > 0 {
			// A preferences change only needs to authorize referenced views.
			ids := prefs.Favorites
			if prefs.DefaultID != "" {
				ids = append(slices.Clone(ids), prefs.DefaultID)
			}
			items, err := t.listViews(object, write, ids, nil)
			if err != nil {
				return err
			}
			visible := viewChoices(items)
			if prefs.DefaultID != "" && !visible[prefs.DefaultID] {
				return records.ErrInvalid
			}
			for _, id := range prefs.Favorites {
				if _, ok := visible[id]; !ok {
					return records.ErrInvalid
				}
			}
		}
		args := []any{object, p.SubjectID, prefs.Favorites, prefs.DefaultID}
		stmt := `INSERT INTO ` + viewPreferences + `(object_key,user_id,version,favorites,default_id)
 VALUES($1,$2,1,$3::text[]::uuid[],nullif($4,'')::uuid) ON CONFLICT DO NOTHING`
		if prefs.Version > 0 {
			stmt = `UPDATE ` + viewPreferences + ` SET version=version+1,favorites=$3::text[]::uuid[],default_id=nullif($4,'')::uuid
 WHERE object_key=$1 AND user_id=$2 AND version=$5`
			args = append(args, prefs.Version)
		}
		tag, err := t.Exec(ctx, stmt, args...)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrVersionConflict
		}
		return t.advanceViews(false)
	})
	if err != nil {
		return records.ViewPreferences{}, err
	}
	prefs.Version++
	return prefs, nil
}
