package postgres

import (
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// The published graph and the live rule are the only owners of a
// subscription. A draft edit, previous version or queued task cannot
// independently add a listener. Each owner contributes at most one row.
const activeActionSubscribers = `
	SELECT v.definition->>'actionKey' AS action_key, d.key AS process, ''::text AS outgoing_id,
		v.definition->>'object' AS object_key
	FROM ` + workflowDrafts + ` d JOIN ` + workflowVersions + ` v ON v.key=d.key AND v.version=d.active
	WHERE d.deleted_at IS NULL AND d.active>0 AND v.definition->>'actionKey'<>''
	UNION ALL
	SELECT r.trigger->>'actionKey', '', r.id::text, r.object_key
	FROM ` + outgoingRules + ` r WHERE r.active AND (r.primary_since>0 OR r.additional_since>0)
		AND r.trigger->>'actionKey'<>''`

type actionSubscriber struct {
	process, outgoingID string
}

// An empty key loads the directory once for button discovery. A launch
// or settings change needs only the subscribers of the specified action.
func (t *recordTx) subscriptions(key string) (map[string][]actionSubscriber, error) {
	rows, err := t.Query(t.ctx, `SELECT action_key,process,outgoing_id FROM (`+activeActionSubscribers+`) AS s
		WHERE $1='' OR action_key=$1 ORDER BY action_key,(process=''),process,outgoing_id`, key)
	if err != nil {
		return nil, err
	}
	result := map[string][]actionSubscriber{}
	var name string
	var target actionSubscriber
	_, err = pgx.ForEachRow(rows, []any{&name, &target.process, &target.outgoingID}, func() error {
		result[name] = append(result[name], target)
		return nil
	})
	return result, err
}

func (t *recordTx) actionSubscribers(key string) ([]actionSubscriber, error) {
	byKey, err := t.subscriptions(key)
	return byKey[key], err
}

func checkWorkflowSubscriber(settings workflows.ActionSettings, d workflows.Definition) error {
	if err := settings.CheckTarget(d); err != nil {
		return err
	}
	if !slices.Contains(settings.Placements, "api") {
		return settings.CheckInputs(d.Parameters)
	}
	return nil
}

func checkOutgoingSubscriber(settings workflows.ActionSettings, rule integrations.OutgoingRule) error {
	if err := checkOutgoingTarget(rule, settings); err != nil {
		return err
	}
	if !slices.Contains(settings.Placements, "api") {
		return settings.CheckInputs(rule.Parameters)
	}
	return nil
}

// Check both sides of a change. The action editor cannot invalidate an
// active listener, and activation must check against the latest settings.
func (r *RecordRepository) checkActionSubscribers(t *recordTx, key string, settings workflows.ActionSettings) error {
	subscribers, err := t.actionSubscribers(key)
	if err != nil {
		return err
	}
	for _, subscriber := range subscribers {
		if subscriber.process != "" {
			d, err := t.process(subscriber.process, 0)
			if err != nil {
				return err
			}
			if err := checkWorkflowSubscriber(settings, d.Definition); err != nil {
				return err
			}
		} else {
			rule, _, err := r.loadOutgoing(t, subscriber.outgoingID, false)
			if err != nil {
				return err
			}
			if err := checkOutgoingSubscriber(settings, rule); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *recordTx) subscriptionGrant() error {
	admin, err := t.actionGrant("read")
	if err != nil || admin {
		return err
	}
	return t.workflowGrant("actions", "update")
}

func (t *recordTx) subscriptionSettings(key string) (workflows.ActionSettings, error) {
	var settings workflows.ActionSettings
	// Both editors check each other in serializable transactions. A row
	// lock here would invert the action editor's action -> rule lock order.
	err := t.QueryRow(t.ctx, "SELECT settings FROM "+workflowActions+
		" WHERE key=$1 AND process IS NULL AND outgoing_id IS NULL", key).Scan(&settings)
	if errors.Is(err, pgx.ErrNoRows) {
		return settings, &workflows.Issue{Input: "actionKey"}
	}
	if err != nil || settings.Scope == "global" {
		return settings, err
	}
	allowed, err := t.actionObject(settings.Object)
	if err == nil && !allowed {
		err = records.ErrForbidden
	}
	return settings, err
}

func (t *recordTx) checkWorkflowSubscription(key string, published int64, d workflows.Definition, active bool) error {
	var previous string
	if published > 0 {
		if err := t.QueryRow(t.ctx, "SELECT coalesce(definition->>'actionKey','') FROM "+workflowVersions+
			" WHERE key=$1 AND version=$2", key, published).Scan(&previous); err != nil {
			return err
		}
	}
	if !active {
		d.ActionKey = ""
	}
	if previous == "" && d.ActionKey == "" {
		return nil
	}
	if err := t.subscriptionGrant(); err != nil {
		return err
	}
	if previous != "" && previous != d.ActionKey {
		if _, err := t.subscriptionSettings(previous); err != nil {
			return err
		}
	}
	if d.ActionKey == "" {
		return nil
	}
	settings, err := t.subscriptionSettings(d.ActionKey)
	if err != nil {
		return err
	}
	return checkWorkflowSubscriber(settings, d)
}
