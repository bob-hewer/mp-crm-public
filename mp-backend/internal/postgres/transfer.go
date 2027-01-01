package postgres

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// Check live external references and UUID collisions before staging a
// publication. Changes between preview and commit are rechecked by the
// normal graph writer and the global identity primary key.
func (r *RecordRepository) InspectImport(ctx context.Context, p access.Principal, base string, candidate *metadata.Catalog, pages [][]records.Node, external []records.Ref) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		groups := map[string][]string{}
		for _, ref := range external {
			groups[ref.Object] = append(groups[ref.Object], ref.ID)
		}
		for object, ids := range groups {
			for page := range slices.Chunk(ids, records.MaxRequestRecords) {
				if err := t.checkReadableTargets(object, page); err != nil {
					return err
				}
			}
		}
		if candidate.Digest() != base {
			t.recordModel = recordModelFor(candidate, t.kanban)
		}
		t.suppressWorkflows = true
		for _, page := range pages {
			var ids []string
			for _, row := range page {
				if row.Version == 0 {
					ids = append(ids, row.ID)
				}
			}
			var conflict bool
			if err := t.QueryRow(ctx, "SELECT EXISTS (SELECT FROM "+accountIdentities+" WHERE id=ANY($1::text[]::uuid[]))", ids).Scan(&conflict); err != nil {
				return err
			}
			if conflict {
				return records.ErrConflict
			}
			graph, err := importGraph(candidate, page)
			if err != nil {
				return err
			}
			if err := t.newGraph(graph.Root().Ref()).previewImport(graph); err != nil {
				return err
			}
		}
		return nil
	})
}

func (t *recordTx) authorizeImport(base string) error {
	if t.cat.Digest() != base {
		return metadata.ErrRevisionConflict
	}
	return t.authorizeTransfer()
}

func (t *recordTx) authorizeTransfer() error {
	if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
		return err
	}
	return requirePublishedSettings(t.ctx, t.Tx, t.cat, t.actor, "metadata", "update", records.ErrForbidden)
}

func (r *RecordRepository) ImportRecords(ctx context.Context, p access.Principal, base string, pages [][]records.Node, check *records.ImportCheck) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		if err := t.checkImportMatches(check); err != nil {
			return err
		}
		if err := t.importArchive(pages); err != nil {
			return err
		}
		return t.acceptImport(pages, transfer.Totals{})
	})
}

// A configuration transfer uses the publisher's transaction. Bad record
// values or dependencies reject both the DDL and every imported page.
func (s *Service) PublishImport(ctx context.Context, c *metadata.Catalog, base string, p access.Principal, pages [][]records.Node, check *records.ImportCheck, in transfer.ImportDefinitions) error {
	totals := transfer.Totals{Objects: len(in.Objects), Catalogs: len(in.Catalogs)}
	op := catalogOperation{importRows: func(tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, p, records.ErrForbidden); err != nil {
			return err
		}
		if check != nil {
			// The catalog lock still fences record writers. Use the same keys
			// and permissions as preview, before activating any new indexes.
			prior := s.recordModel.Load()
			if prior == nil || prior.cat.Digest() != base {
				return metadata.ErrRevisionConflict
			}
			preview := newRecordTx(ctx, tx, prior, p, records.GraphRules{})
			if err := preview.checkImportMatches(check); err != nil {
				return err
			}
		}
		t := newRecordTx(ctx, tx, s.buildRecordModel(c), p, records.GraphRules{})
		if err := t.importArchive(pages); err != nil {
			return err
		}
		if err := t.importSettings(in.Settings); err != nil {
			return err
		}
		if err := t.flushHistory(); err != nil {
			return err
		}
		return t.acceptImport(pages, totals)
	}}
	if len(in.Roles) == 0 {
		return s.publishObjects(ctx, c, base, p, op)
	}
	initialized := metadata.RoleKeys{}
	for _, role := range in.Roles {
		if role.Create {
			initialized[role.Key] = role.ID
		}
	}
	op.scheduleEditor = &p
	return s.publishCatalog(ctx, c.WithInitializedRoles(initialized, false), false, base, op, func(ctx context.Context, tx pgx.Tx) error {
		prior := s.recordModel.Load()
		if prior == nil || prior.cat.Digest() != base {
			return metadata.ErrRevisionConflict
		}
		t := newRecordTx(ctx, tx, prior, p, records.GraphRules{})
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		if err := requireProtectionEditor(ctx, tx, p, prior.cat, c); err != nil {
			return err
		}
		t.suppressWorkflows = true
		t.rolePublisher = true
		for _, role := range in.Roles {
			ref := records.Ref{Object: "Role", ID: role.ID}
			if !role.Create {
				if err := t.requireActive(ref); err != nil {
					return err
				}
				continue
			}
			if _, err := t.newGraph(ref).saveChange(records.Change{Values: map[string]any{"name": role.Name, "key": role.Key}}); err != nil {
				return recordError(err)
			}
		}
		return t.flushHistory()
	})
}

func (t *recordTx) acceptImport(pages [][]records.Node, totals transfer.Totals) error {
	for _, page := range pages {
		totals.Records += len(page)
	}
	return finishTransfer(t.ctx, t.Tx, t.actor, totals, "")
}

func (t *recordTx) importArchive(pages [][]records.Node) error {
	// A migration must not replay outbound automations for historical rows.
	t.suppressWorkflows = true
	for _, page := range pages {
		if err := t.createImportedGraph(page); err != nil {
			return err
		}
	}
	return nil
}

func importGraph(c *metadata.Catalog, page []records.Node) (*records.Graph, error) {
	if len(page) == 0 {
		return nil, records.ErrInvalid
	}
	graph, err := records.NewGraphWithRoots(c, page[0].Object, records.Row{ID: page[0].ID, Version: page[0].Version}, len(page))
	if err != nil {
		return nil, err
	}
	for i, row := range page {
		if row.Version < 0 || !records.ValidID(row.ID) {
			return nil, records.ErrInvalid
		}
		node := graph.Root()
		if i != 0 {
			node, err = graph.Track(row.Object, records.Row{ID: row.ID, Version: row.Version})
			if err != nil {
				return nil, err
			}
		}
		if err = node.Assign(row.Values); err != nil {
			return nil, err
		}
	}
	return graph, nil
}

// Shared by ordinary imports with relations and configuration imports.
// Independent selected roots are permitted, just as on a batch update.
func (t *recordTx) createImportedGraph(page []records.Node) error {
	graph, err := importGraph(t.cat, page)
	if err != nil {
		return err
	}
	plan := t.newGraph(graph.Root().Ref())
	for _, row := range page {
		plan.batchRoots = append(plan.batchRoots, row.ID)
	}
	if _, err := plan.persistGraph(graph); err != nil {
		return err
	}
	for _, row := range page {
		if err := t.checkAccess(records.Ref{Object: row.Object, ID: row.ID}, "read", nil); err != nil {
			return err
		}
	}
	return nil
}
