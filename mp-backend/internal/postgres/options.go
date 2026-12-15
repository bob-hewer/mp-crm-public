package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (t *recordTx) requireOptionField(source records.QuerySource, key string) error {
	object := source.Object
	if t.actor.KeyID != "" || key == "" || object == "User" || reservationObject(object) ||
		!records.ReadableField(t.cat, t.actor, object, key) {
		return records.ErrForbidden
	}
	graph, err := t.sourceGraph(&source)
	if err != nil {
		return err
	}
	root := graph.Root()
	mask, _, err := t.draftReadScope(graph, root)
	if err != nil {
		return err
	}
	if !t.decisions[object].Permits("read", mask, key) || !records.WritableField(t.cat, t.actor, object, key, root.IsDraft()) {
		return records.ErrForbidden
	}
	return t.checkGraphFields(graph, root, []string{key})
}

// Check the actual card before looking up an existing label or preparing a
// publication. Only the server-side draft graph can supply proposed values.
func (r *RecordRepository) CheckOptionField(ctx context.Context, p iam.Principal, input records.OptionRequest) (string, error) {
	var revision string
	err := r.run(ctx, p, func(t *recordTx) error {
		if t.cat.CustomOptionCatalog(input.Source.Object, input.Field) == "" {
			return records.ErrForbidden
		}
		revision = t.cat.Digest()
		return t.requireOptionField(input.Source, input.Field)
	})
	return revision, err
}

// Check the previous publication and current row permissions again under the
// publication lock. An ordinary field grant must never publish manager edits.
func (s *Service) PublishFieldOption(ctx context.Context, next *metadata.Catalog, expected string, p iam.Principal, input records.OptionRequest) error {
	if expected == "" {
		return metadata.ErrRevisionConflict
	}
	return s.publishCatalog(ctx, next, false, expected, catalogOperation{}, func(ctx context.Context, tx pgx.Tx) error {
		prior := s.recordModel.Load()
		if prior == nil || prior.cat.Digest() != expected {
			return records.ErrUnavailable
		}
		t := newRecordTx(ctx, tx, prior, p, records.GraphRules{})
		if err := t.requireOptionField(input.Source, input.Field); err != nil {
			return err
		}
		prepared, err := records.PrepareOption(prior.cat, input)
		if err != nil || prepared.Revision != "" || !next.OnlyCatalogOptionsChanged(prior.cat, prepared.CatalogID, prepared.Options) {
			return records.ErrForbidden
		}
		return nil
	})
}
