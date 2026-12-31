package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (r *RecordRepository) Audit(ctx context.Context, p access.Principal, ref records.Ref, q records.HistoryQuery) (records.HistoryPage, error) {
	if err := records.ValidateAudit(ref, q); err != nil {
		return records.HistoryPage{}, err
	}
	var page records.HistoryPage
	err := r.run(ctx, p, func(t *recordTx) error {
		if _, ok := humanPrincipal(t.actor); !ok {
			return records.ErrForbidden
		}
		if err := requirePublishedSettings(ctx, t.Tx, t.cat, t.actor, "audit", "read", records.ErrForbidden); err != nil {
			return err
		}
		var err error
		page, err = t.historyPage(ref, q, nil)
		return err
	})
	if err != nil {
		return records.HistoryPage{}, err
	}
	return page, nil
}

// Batch the same lifecycle and feed checks as a single card. Records with
// the same object and row scopes share one field and target projection.
func (t *recordTx) auditViews(rows []historyRow) (map[records.Ref]*historyView, error) {
	ids := map[string][]string{}
	for _, row := range rows {
		ids[row.Object] = append(ids[row.Object], row.ID)
	}
	views := map[records.Ref]*historyView{}
	for object, group := range ids {
		plan, err := t.changeSelection(records.Ref{Object: object})
		if err == nil {
			err = t.allow(object, "read_feed")
		}
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		d := t.decisions[object]
		mask := t.scopeMask(object, d, d.RequiredScopes("read")|d.RequiredScopes("read_feed"), &plan.args, &plan)
		plan.from += " AND o.id=ANY(" + addArg(&plan.args, group) + "::text[]::uuid[])"
		cursor, err := t.Query(t.ctx, "SELECT o.id::text,"+mask+plan.tables+plan.from, plan.args...)
		if err != nil {
			return nil, err
		}
		byScope := map[metadata.RowScopes]*historyView{}
		var id string
		var scopes metadata.RowScopes
		_, err = pgx.ForEachRow(cursor, []any{&id, &scopes}, func() error {
			if _, found := byScope[scopes]; !found {
				v, err := t.historyProjection(records.Ref{Object: object}, d, scopes)
				if err != nil && !errors.Is(err, records.ErrNotFound) {
					return err
				}
				byScope[scopes] = v
			}
			views[records.Ref{Object: object, ID: id}] = byScope[scopes]
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return views, nil
}
