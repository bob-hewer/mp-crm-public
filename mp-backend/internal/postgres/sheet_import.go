package postgres

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// PrepareSheetImport may use a candidate with extra scalar fields. It is
// request-local and never enters the published record model cache.
func (r *RecordRepository) PrepareSheetImport(ctx context.Context, p access.Principal, object, base string, candidate *metadata.Catalog, skip bool) (records.RecordSchema, bulk.CheckSheetRows, error) {
	var view records.RecordSchema
	var model *recordModel
	err := r.run(ctx, p, func(t *recordTx) error {
		if t.cat.Digest() != base {
			return records.ErrConflict
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		if err := t.allow(object, "create"); err != nil {
			return err
		}
		if skip && !t.decisions[object].Admin {
			return records.ErrForbidden
		}
		model = t.recordModel
		if candidate.Digest() != base {
			model = recordModelFor(candidate, t.kanban)
			t.recordModel = model
		}
		var err error
		view, err = t.recordSchema(object, true)
		return err
	})
	if err != nil {
		return records.RecordSchema{}, nil, err
	}
	validate := func(ctx context.Context, rows []map[string]any) ([]error, error) {
		issues := make([]error, len(rows))
		err := r.run(ctx, p, func(t *recordTx) error {
			if t.cat.Digest() != base {
				return records.ErrConflict
			}
			if err := t.allow(object, "read"); err != nil {
				return err
			}
			if err := t.allow(object, "create"); err != nil {
				return err
			}
			t.recordModel = model
			t.suppressWorkflows = skip
			for i, values := range rows {
				if values == nil {
					continue
				}
				root := records.Node{Object: object, ID: records.NewID(), Values: values}
				graph, err := records.CommandGraph(t.cat, root, nil)
				if err == nil {
					err = t.newGraph(graph.Root().Ref()).previewImport(graph)
				}
				if err != nil && !errors.Is(err, records.ErrInvalid) {
					return err
				}
				issues[i] = err
			}
			return nil
		})
		return issues, err
	}
	return view, validate, nil
}

// MatchSheetLabels checks the same row and attribute grants as a query.
// Count unique matching rows so a login and title of one account may agree.
func (r *RecordRepository) MatchSheetLabels(ctx context.Context, p access.Principal, object string, labels []string) (map[string]string, error) {
	if len(labels) < 1 || len(labels) > records.MaxRequestRecords {
		return nil, jobs.ErrInvalid
	}
	found := map[string]string{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		plan := t.baseSelection(object)
		title := t.relationTitle(object)
		terms := []string{"(o.id::text)"}
		for _, a := range t.cat.Attributes(object) {
			if a.Storage != "column" || a.Kind != "text" || a.Field != title && (object != "User" || a.Field != "login") || !metadata.QueryEnabled(t.defs.Objects[object].Fields[a.Field], "filter") {
				continue
			}
			guard, err := t.visibleAt(object, a, plan.mask, &plan.args)
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			terms = append(terms, "(CASE WHEN "+guard+" THEN o."+attr(a.Key)+" END)")
		}
		query := "SELECT matched.label,CASE WHEN COUNT(DISTINCT o.id)=1 THEN min(o.id::text) ELSE '' END" + plan.tables +
			" CROSS JOIN LATERAL (VALUES " + strings.Join(terms, ",") + ") matched(label)" + plan.from +
			" AND matched.label=ANY(" + addArg(&plan.args, labels) + "::text[]) GROUP BY matched.label"
		rows, err := t.Query(ctx, query, plan.args...)
		if err != nil {
			return err
		}
		var label, id string
		_, err = pgx.ForEachRow(rows, []any{&label, &id}, func() error { found[label] = id; return nil })
		return err
	})
	return found, err
}

// Only the private, server-produced sheet descriptor carries a revision or a
// workflow policy. Never reinterpret an ordinary JSON import as such a request.
func (t *recordTx) checkSheetImport(object string, raw []byte) error {
	revision, skip := bulk.SheetPolicy(raw)
	if revision == "" {
		return nil
	}
	if t.cat.Digest() != revision {
		return records.ErrConflict
	}
	if skip && !t.decisions[object].Admin {
		return records.ErrForbidden
	}
	t.suppressWorkflows = skip
	return nil
}

// Reuse the ordinary spool writer inside the authorized publication. A key
// conflict or incomplete input must also roll back the added columns.
func (s *Service) PublishSheetImport(ctx context.Context, c *metadata.Catalog, base string, p access.Principal, sheet bulk.SheetJob) (jobs.Job, error) {
	var accepted jobs.Job
	err := s.publishObjects(ctx, c, base, p, catalogOperation{importRows: func(tx pgx.Tx) error {
		t := newRecordTx(ctx, tx, s.buildRecordModel(c), p, records.GraphRules{})
		scoped := &RecordRepository{transaction: t}
		var err error
		accepted, err = scoped.StageBulkImport(ctx, p, sheet.Object, sheet.Request, sheet.PageCount, sheet.Next)
		return err
	}})
	if err != nil {
		return jobs.Job{}, err
	}
	return accepted, nil
}
