package postgres

import (
	"errors"
	"strconv"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// The first launch owns the caller's replay key. Its private action snapshot
// also pins the ordered recipients, including any rules subsequently deleted.
// Worker jobs and API responses never need to resolve the subscriptions again.
type acceptedAction struct {
	Revision int64            `json:"revision"`
	Targets  []acceptedTarget `json:"targets"`
}

type acceptedTarget struct {
	workflows.ActionLaunch
	Process    string `json:"process,omitempty"`
	OutgoingID string `json:"outgoingId,omitempty"`
}

func (a acceptedAction) receipt(browser bool) workflows.Receipt {
	out := workflows.Receipt{ID: a.Targets[0].ID, Version: a.Revision}
	// A button can outlive a change of subscribers. Return the actual
	// destination kind even for a single browser launch.
	if browser || len(a.Targets) > 1 {
		launches := make([]workflows.ActionLaunch, len(a.Targets))
		for i, target := range a.Targets {
			launches[i] = target.ActionLaunch
		}
		out.Launches = &launches
	}
	return out
}

// Discovery and execution must agree on which subscribers the caller may
// invoke. Do not reveal inaccessible processes or pass them record data.
func (r *RecordRepository) visitSubscribers(t *recordTx, subscribers []actionSubscriber, settings workflows.ActionSettings,
	visit func(workflowDestination) error) error {
	if !actionVisible(t.actor, settings.Placements) {
		return records.ErrNotFound
	}
	if err := t.outgoingLaunchAccess(settings.Object); err != nil {
		return err
	}
	for _, target := range subscribers {
		dst, err := r.launchDestination(t, target, 0, &settings, true, false)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if err := visit(dst); err != nil {
			return err
		}
	}
	return nil
}

func (r *RecordRepository) standaloneActions(t *recordTx, add func(workflows.Action, workflows.ActionSettings)) error {
	rows, err := t.Query(t.ctx, "SELECT key,revision,settings FROM "+workflowActions+" WHERE process IS NULL AND outgoing_id IS NULL")
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.ManagedAction, error) {
		var a workflows.ManagedAction
		err := row.Scan(&a.Key, &a.Revision, &a.Settings)
		return a, err
	})
	if err != nil || len(items) == 0 {
		return err
	}
	byKey, err := t.subscriptions("")
	if err != nil {
		return err
	}
	for _, a := range items {
		action := workflows.Action{Key: a.Key, Version: a.Revision, Disabled: true, Outgoing: true}
		err := r.visitSubscribers(t, byKey[a.Key], a.Settings, func(dst workflowDestination) error {
			action.Disabled = false
			action.Inline = action.Inline || dst.graph.Inline
			action.Outgoing = action.Outgoing && dst.rule.ID != ""
			return nil
		})
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if action.Disabled {
			if t.actor.KeyID != "" || len(byKey[a.Key]) != 0 {
				continue
			}
			action.Outgoing = false
		}
		add(action, a.Settings)
	}
	return nil
}

func (r *RecordRepository) dispatchAction(t *recordTx, key string, revision int64, settings workflows.ActionSettings, call *workflowRequest, out *workflows.Receipt) error {
	accepted := acceptedAction{Revision: revision}
	subscribers, err := t.actionSubscribers(key)
	if err != nil {
		return err
	}
	err = r.visitSubscribers(t, subscribers, settings, func(dst workflowDestination) error {
		request := call.key
		if index := len(accepted.Targets); index > 0 {
			// The control byte is outside ValidReplayKey. A sibling's internal
			// identity cannot consume a key that a caller may submit later.
			request = "\x1f" + strconv.Itoa(index) + ":" + request
		}
		var receipt workflows.Receipt
		if err := call.execute(t, dst, request, &receipt); err != nil {
			return err
		}
		accepted.Targets = append(accepted.Targets, acceptedTarget{
			Process: dst.graph.Key, OutgoingID: dst.rule.ID,
			ActionLaunch: workflows.ActionLaunch{ID: receipt.ID, Version: receipt.Version,
				Inline: t.actor.KeyID == "" && dst.graph.Inline, Outgoing: dst.rule.ID != ""},
		})
		return nil
	})
	if err != nil {
		return err
	}
	if len(accepted.Targets) == 0 {
		return records.ErrNotFound
	}
	if call.mode == "preview" {
		*out = workflows.Receipt{Version: revision}
		return nil
	}
	first := accepted.Targets[0]
	stmt := "UPDATE " + workflowRuns + " SET action_settings=jsonb_set(action_settings,'{dispatch}',$2) WHERE id=$1"
	if first.Outgoing {
		stmt = "UPDATE " + outgoingLaunches + " SET settings=jsonb_set(settings,'{dispatch}',$2) WHERE id=$1"
	}
	tag, err := t.Exec(t.ctx, stmt, first.ID, accepted)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return records.ErrConflict
	}
	*out = accepted.receipt(t.actor.KeyID == "")
	return nil
}

func (r *RecordRepository) replaySubscribers(t *recordTx, previous acceptedWorkflow, call *workflowRequest, out *workflows.Receipt) error {
	if previous.action == nil || previous.dispatch.Revision <= 0 || len(previous.dispatch.Targets) == 0 {
		return records.ErrConflict
	}
	for _, item := range previous.dispatch.Targets {
		if item.ID == "" || item.Version <= 0 || (item.Process == "") == (item.OutgoingID == "") {
			return records.ErrConflict
		}
		target := actionSubscriber{process: item.Process, outgoingID: item.OutgoingID}
		dst, err := r.launchDestination(t, target, item.Version, previous.action, true, false)
		if err != nil {
			return err
		}
		receipt := workflows.Receipt{ID: item.ID, Version: item.Version}
		if err := call.execute(t, dst, call.key, &receipt); err != nil {
			return err
		}
	}
	*out = previous.dispatch.receipt(t.actor.KeyID == "")
	return nil
}
