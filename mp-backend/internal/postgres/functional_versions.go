package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/workflows"
)

// Keep existing generation IDs intact. Queued occurrences and running
// processes reference those IDs even after a publication has been withdrawn.
func checkVersionColumns(ctx context.Context, tx pgx.Tx, migrate bool, table, upgrade string) (bool, error) {
	var installed bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='working_version' AND NOT attisdropped)", table).Scan(&installed); err != nil {
		return false, err
	}
	if installed {
		return false, nil
	}
	if !migrate {
		return false, migrationNeeded("functional versions")
	}
	_, err := tx.Exec(ctx, "ALTER TABLE "+table+" ADD COLUMN working_version bigint NOT NULL DEFAULT 1; "+upgrade)
	return err == nil, err
}

func checkWorkflowVersions(ctx context.Context, tx pgx.Tx, migrate bool) error {
	added, err := checkVersionColumns(ctx, tx, migrate, workflowDrafts, `ALTER TABLE `+workflowVersions+` ADD COLUMN functional_version bigint;
 UPDATE `+workflowVersions+` SET functional_version=version;
 ALTER TABLE `+workflowVersions+` ALTER COLUMN functional_version SET NOT NULL;
`)
	if err != nil || !added {
		return err
	}
	// Compare the editable form of the plan. Stored plans flatten nested
	// blocks and carry runtime fields that are absent in the draft.
	rows, err := tx.Query(ctx, `SELECT d.key,d.draft,v.definition,v.version FROM `+workflowDrafts+` d
 JOIN LATERAL (SELECT definition,version FROM `+workflowVersions+` WHERE key=d.key ORDER BY version DESC LIMIT 1) v ON true`)
	if err != nil {
		return err
	}
	type upgrade struct {
		key     string
		version int64
	}
	updates, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (upgrade, error) {
		var u upgrade
		var draft workflows.Definition
		var plan workflows.Plan
		if err := row.Scan(&u.key, &draft, &plan, &u.version); err != nil {
			return u, err
		}
		published, err := plan.PublicationDefinition()
		if err != nil {
			return u, err
		}
		if !sameWorkflow(draft, published) {
			u.version++
		}
		return u, nil
	})
	if err != nil {
		return err
	}
	for _, u := range updates {
		if _, err := tx.Exec(ctx, "UPDATE "+workflowDrafts+" SET working_version=$2 WHERE key=$1", u.key, u.version); err != nil {
			return err
		}
	}
	return nil
}

func withoutPositions(nodes map[string]workflows.Node) map[string]workflows.Node {
	out := maps.Clone(nodes)
	for id, node := range out {
		node.Position = nil
		if node.Body != nil {
			g := *node.Body
			g.Nodes = withoutPositions(g.Nodes)
			node.Body = &g
		}
		node.Branches = slices.Clone(node.Branches)
		for i, g := range node.Branches {
			node.Branches[i].Nodes = withoutPositions(g.Nodes)
		}
		out[id] = node
	}
	return out
}

func sameWorkflow(a, b workflows.Definition) bool {
	encode := func(d workflows.Definition) []byte {
		d.TriggerPosition = nil
		d.Nodes = withoutPositions(d.Nodes)
		raw, _ := json.Marshal(d)
		return raw
	}
	return bytes.Equal(encode(a), encode(b))
}
