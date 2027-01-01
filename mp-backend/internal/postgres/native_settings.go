package postgres

import (
	"context"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/core/workflows"
)

func (r *RecordRepository) TransferSettings(ctx context.Context, p access.Principal, base string, objects []string) (map[string]transfer.ObjectSettings, error) {
	settings := map[string]transfer.ObjectSettings{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		for _, object := range objects {
			if !t.cat.HasRecordObject(object) {
				continue
			}
			if err := t.editLayout(object); err != nil {
				return err
			}
			item := transfer.ObjectSettings{Layouts: map[string]records.Layout{}, Views: map[string]records.SavedView{}, Workflows: map[string]transfer.PortableWorkflow{}}
			rows, err := t.Query(ctx, "SELECT layout_key,fields,content,version FROM "+layouts+" WHERE object_key=$1", object)
			if err != nil {
				return err
			}
			var key string
			var layout records.Layout
			_, err = pgx.ForEachRow(rows, []any{&key, &layout.Fields, &layout.Content, &layout.Version}, func() error { item.Layouts[key] = layout; return nil })
			if err != nil {
				return err
			}
			views, err := t.listViews(object, false, nil, nil)
			if err != nil {
				return err
			}
			for _, view := range views {
				if view.Scope == records.SharedView {
					item.Views[view.ID] = view
				}
			}
			rows, err = t.Query(ctx, "SELECT d.key,d.draft,v.definition,d.revision,d.active FROM "+workflowDrafts+" d LEFT JOIN "+workflowVersions+" v ON d.key=v.key AND d.active=v.version WHERE d.draft->>'object'=$1 AND d.deleted_at IS NULL", object)
			if err != nil {
				return err
			}
			for rows.Next() {
				var f transfer.PortableWorkflow
				if err := rows.Scan(&key, &f.Draft, &f.Published, &f.Revision, &f.Active); err != nil {
					rows.Close()
					return err
				}
				item.Workflows[key] = f
			}
			if err = rows.Err(); err != nil {
				return err
			}
			if !item.Empty() {
				settings[object] = item
			}
		}
		return nil
	})
	return settings, err
}

func (t *recordTx) importSettings(settings map[string]transfer.ObjectSettings) error {
	repo := &RecordRepository{transaction: t}
	for _, object := range slices.Sorted(maps.Keys(settings)) {
		item := settings[object]
		for _, key := range slices.Sorted(maps.Keys(item.Layouts)) {
			layout := item.Layouts[key]
			layout.Revision = t.cat.Digest()
			if _, err := repo.PutLayout(t.ctx, t.actor, object, key, layout); err != nil {
				return err
			}
		}
		for _, id := range slices.Sorted(maps.Keys(item.Views)) {
			view := item.Views[id]
			if view.Version == 0 {
				inserted, err := repo.CreateView(t.ctx, t.actor, object, view.ViewSpec)
				if err != nil {
					return err
				}
				// Bind the portable UUID before another setting can refer to it.
				if _, err := t.Exec(t.ctx, "UPDATE "+savedViews+" SET id=$2 WHERE id=$1", inserted.ID, id); err != nil {
					return recordError(err)
				}
			} else if _, err := repo.ReplaceView(t.ctx, t.actor, object, id, view.Version, view.ViewSpec); err != nil {
				return err
			}
		}
		for _, key := range slices.Sorted(maps.Keys(item.Workflows)) {
			f := item.Workflows[key]
			save := func(def workflows.Definition) error {
				saved, err := repo.SaveWorkflow(t.ctx, t.actor, key, workflows.Draft{Definition: def, Revision: f.Revision, ExpectedPublished: &f.Active})
				f.Revision = saved.Revision
				return err
			}
			if f.Published != nil {
				if err := save(*f.Published); err != nil {
					return err
				}
			}
			if f.Published != nil || f.Active != 0 {
				saved, err := repo.PublishWorkflow(t.ctx, t.actor, key, f.Revision, f.Published != nil)
				if err != nil {
					return err
				}
				f.Revision, f.Active = saved.Revision, saved.Published
			}
			if f.Published == nil || !sameWorkflow(*f.Published, f.Draft) {
				if err := save(f.Draft); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
