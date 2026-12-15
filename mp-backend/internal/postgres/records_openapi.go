package postgres

import (
	"context"
	"errors"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/storage"
)

var _ integrations.CatalogRepository = (*RecordRepository)(nil)

// Resolve credential limits, live role and group assignments, the accepted
// metadata publication and workflow versions in one database snapshot.
func (r *RecordRepository) IntegrationCatalog(ctx context.Context, p access.Principal) (integrations.Catalog, error) {
	var out integrations.Catalog
	if p.KeyID == "" {
		return out, access.ErrInvalidCredential
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		out.Storage = map[string][]string{}
		for _, purpose := range storage.Purposes() {
			for _, op := range []string{"read", "write"} {
				action, scope, _ := storage.TransferPermission(purpose, op)
				if !slices.Contains(p.KeyScopes, scope) {
					continue
				}
				allowed, err := checkResource(ctx, t.Tx, t.cat, p, "files", purpose, action, scope)
				if err != nil {
					return err
				}
				if allowed {
					out.Storage[op] = append(out.Storage[op], purpose)
				}
			}
		}
		write, err := t.readWithWriteScope("")
		if errors.Is(err, records.ErrForbidden) && len(out.Storage) > 0 {
			return nil
		}
		if err != nil {
			return err
		}
		out.RecordRead, out.RecordWrite = true, write
		catalog, err := t.objectCatalog(write)
		if err != nil {
			return err
		}
		out.Revision = catalog.Revision
		for _, item := range catalog.Items {
			object := item.Object
			description, err := t.recordSchema(object, write)
			if err != nil {
				return err
			}
			obj := integrations.Object{ObjectActions: item, Fields: map[string]integrations.Field{}, Attach: write && t.decisions[object].AllowsObject(object, "attach")}
			obj.Match = schema.HasTrashMarker(object) && t.cat.ObjectUse(object).Filterable
			for key, field := range description.Fields {
				_, ft, _ := t.cat.RecordField(object, key)
				obj.Fields[key] = integrations.Field{
					Type: field.Type, Relation: field.Relation, Targets: field.Targets, Attributes: field.Attributes,
					Multiple: field.Multiple, Compound: len(ft.Attributes) > 1, Create: field.Create, Update: field.Update,
				}
			}
			// Publish only complete, visible keys. A partial composite key
			// cannot identify a record and would reveal restricted fields.
			if indexes := description.Indexes; obj.Match && indexes != nil {
				for _, field := range indexes.Fields {
					if field.Unique {
						obj.UniqueKeys = append(obj.UniqueKeys, []string{field.Field})
					}
				}
				for _, group := range indexes.Groups {
					if group.Unique {
						obj.UniqueKeys = append(obj.UniqueKeys, group.Fields)
					}
				}
			}
			if pipeline := t.pipelines[object]; pipeline != nil {
				if _, visible := obj.Fields[pipeline.Field]; visible {
					obj.Pipeline = pipeline.Field
					actions, err := t.pipelineActions(object)
					if err != nil {
						return err
					}
					for _, a := range actions {
						if !slices.ContainsFunc(a.Required, func(k string) bool { _, ok := obj.Fields[k]; return !ok }) {
							obj.Transitions = append(obj.Transitions, a)
						}
					}
				}
			}
			out.Objects = append(out.Objects, obj)
		}
		if !write {
			return nil
		}
		out.Actions, err = t.workflowActions()
		if err != nil {
			return err
		}
		out.Hooks, err = t.workflowHooks()
		return err
	})
	if err != nil {
		return integrations.Catalog{}, err
	}
	return out, nil
}
