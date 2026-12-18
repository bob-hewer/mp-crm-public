package postgres

import (
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Return the same harmless captions as the integration pickers, under their
// respective grants. Never place subscription endpoints or keys in a draft.
func (t *recordTx) workflowIntegrationLabels(d *workflows.Draft) error {
	labels := map[string]string{}
	if key := d.Definition.Trigger.WebhookKey; records.ValidID(key) {
		if err := t.workflowGrant("apiKeys", "read"); err == nil {
			var name string
			err := t.QueryRow(t.ctx, "SELECT u."+attr("name")+" FROM "+recordKeys+" k JOIN "+accountUsers+" u ON u.id=k.user_id WHERE k.id=$1 AND k.revoked_at IS NULL", key).Scan(&name)
			if err == nil {
				labels[key] = name
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		} else if !errors.Is(err, records.ErrForbidden) {
			return err
		}
	}
	d.IntegrationLabels = labels
	var ids []string
	var collect func(map[string]workflows.Node)
	collect = func(nodes map[string]workflows.Node) {
		for _, n := range nodes {
			if records.ValidID(n.Destination) {
				ids = append(ids, n.Destination)
			}
			if n.Body != nil {
				collect(n.Body.Nodes)
			}
			for _, lane := range n.Branches {
				collect(lane.Nodes)
			}
		}
	}
	collect(d.Definition.Nodes)
	if len(ids) == 0 {
		return nil
	}
	if err := t.workflowGrant("apiKeys", "update"); errors.Is(err, records.ErrForbidden) {
		return nil
	} else if err != nil {
		return err
	}
	rows, err := t.Query(t.ctx, "SELECT id::text,origin FROM "+webhookSubscriptions+" WHERE id=ANY($1::text[]::uuid[])", ids)
	if err != nil {
		return err
	}
	var id, origin string
	_, err = pgx.ForEachRow(rows, []any{&id, &origin}, func() error { labels[id] = origin; return nil })
	return err
}
