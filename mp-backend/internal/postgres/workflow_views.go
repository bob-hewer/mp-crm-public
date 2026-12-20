package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Only the browser's explicit card-open command represents a view. Fetching
// records for grids, prefetch, refresh and workflow reads has no side effects.
func (t *recordTx) viewWorkflows(object string) ([]process, error) {
	rows, err := t.Query(t.ctx, activeProcesses+`
 WHERE v.definition->>'object'=$1 AND (
 (v.definition->'trigger'->'events') ? 'read' OR
 (v.definition->'trigger'->'conditions') @> '[{"events":["read"]}]'::jsonb)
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
		eligible, err := t.viewConditions(object, d.Trigger)
		if err != nil {
			return nil, err
		}
		if len(eligible) > 0 {
			d.Trigger.Conditions = eligible
			allowed = append(allowed, d)
		}
	}
	return allowed, nil
}

func (t *recordTx) viewConditions(object string, tr workflows.Trigger) ([]workflows.EventCondition, error) {
	var eligible []workflows.EventCondition
	for _, condition := range tr.EventConditions() {
		if !slices.Contains(condition.Events, "read") {
			continue
		}
		if err := t.checkEventCondition(object, condition); err != nil {
			if unavailableEventCondition(err) {
				continue
			}
			return nil, err
		}
		eligible = append(eligible, condition)
	}
	return eligible, nil
}

func (t *recordTx) observeViews(object string) (bool, error) {
	defs, err := t.viewWorkflows(object)
	if err != nil || len(defs) > 0 {
		return len(defs) > 0, err
	}
	outgoing, err := t.viewOutgoing(object)
	return len(outgoing) > 0, err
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
		if err != nil {
			return err
		}
		outgoing, err := t.viewOutgoing(ref.Object)
		if err != nil || len(defs) == 0 && len(outgoing) == 0 {
			return err
		}
		// One receipt covers every matching workflow and webhook, even when a publication
		// changes between a successful commit and a retry after a lost reply.
		cmd := records.ReplayCommand{Key: request, Action: "read", Object: ref.Object,
			Fingerprint: sha256.Sum256([]byte("view/" + ref.Object + "/" + ref.ID))}
		_, err = t.replay(cmd, func(records.Repository, *metadata.Catalog) (records.MutationResponse, error) {
			opening := &pendingChange{Action: "read", ID: ref.ID, Object: ref.Object}
			for _, d := range defs {
				match, err := t.matchesWorkflowEvent(opening, d.Trigger)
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
			return records.MutationResponse{Status: 204}, t.notifyOutgoingView(opening, outgoing)
		})
		return err
	})
}
