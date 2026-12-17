package postgres

import (
	"context"
	"crypto/sha256"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Only the browser's explicit card-open command represents a view. Fetching
// records for grids, prefetch, refresh and workflow reads has no side effects.
func (t *recordTx) viewWorkflows(object string) ([]process, error) {
	rows, err := t.Query(t.ctx, activeProcesses+`
 WHERE v.definition->>'object'=$1 AND (v.definition->'trigger'->'events') ? 'read'
 ORDER BY v.key`, object)
	if err != nil {
		return nil, err
	}
	defs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (process, error) {
		var d process
		err := d.scan(row)
		return d, err
	})
	if err != nil {
		return nil, err
	}
	var allowed []process
	for _, d := range defs {
		if err := t.canStart(d); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		if err := t.checkEventTrigger(d.Definition); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrInvalid) {
				continue
			}
			return nil, err
		}
		allowed = append(allowed, d)
	}
	return allowed, nil
}

func (r *RecordRepository) ObserveRecord(ctx context.Context, p access.Principal, ref records.Ref, request string) error {
	if p.KeyID != "" || p.SubjectID == "" {
		return records.ErrForbidden
	}
	if !records.ValidID(ref.ID) || !metadata.ValidObjectKey(ref.Object) || !records.ValidReplayKey(request) {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		if err := t.readableTarget(ref); err != nil {
			return err
		}
		defs, err := t.viewWorkflows(ref.Object)
		if err != nil || len(defs) == 0 {
			return err
		}
		// One receipt covers every matching workflow, even when a publication
		// changes between a successful commit and a retry after a lost reply.
		cmd := records.ReplayCommand{Key: request, Action: "read", Object: ref.Object,
			Fingerprint: sha256.Sum256([]byte("view/" + ref.Object + "/" + ref.ID))}
		_, err = t.replay(cmd, func(records.Repository, *metadata.Catalog) (records.MutationResponse, error) {
			for _, d := range defs {
				match, err := t.matchesEventFilter(ref, d.Trigger, false)
				if err != nil {
					return records.MutationResponse{}, err
				}
				if !match {
					continue
				}
				f := d.InitialFrame()
				f.Put("context.id", "uuid", ref.ID)
				if err := d.Parameters.Bind(f, "input", nil); err != nil {
					return records.MutationResponse{}, err
				}
				if _, err := t.beginProcess(d, f, launch{Cause: "read"}); err != nil {
					return records.MutationResponse{}, err
				}
			}
			return records.MutationResponse{Status: 204}, nil
		})
		return err
	})
}
