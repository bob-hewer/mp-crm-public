package postgres

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
)

// ExpressionMaxHops freezes one limit for the next service lifetime. Read
// accepted definitions and stored conditions from the same database snapshot.
func (s *Service) ExpressionMaxHops(ctx context.Context, configured int) (int, error) {
	limit := configured
	err := pgx.BeginTxFunc(ctx, s.sessionPool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var published, views, workflows, outgoing bool
		if err := tx.QueryRow(ctx, `SELECT to_regclass('mpcrm_data.publication_state') IS NOT NULL,
  to_regclass($1) IS NOT NULL,to_regclass($2) IS NOT NULL,to_regclass($3) IS NOT NULL`,
			savedViews, workflowVersions, outgoingRules).Scan(&published, &views, &workflows, &outgoing); err != nil || !published {
			return err
		}
		var raw []byte
		if err := tx.QueryRow(ctx, "SELECT definition FROM mpcrm_data.publication_state WHERE singleton").Scan(&raw); err != nil {
			return err
		}
		var defs metadata.Definitions
		if err := json.Unmarshal(raw, &defs); err != nil {
			return err
		}
		// A path cannot exceed the independent byte budget of its expression.
		ceiling := formula.MaxBytes
		c, err := (metadata.Compiler{MaxHops: &ceiling}).Compile(defs)
		if err != nil {
			// A receipt from a previous metadata format may still require migration.
			// Such releases accepted up to two hops.
			limit = max(limit, formula.DefaultMaxHops)
			return nil
		}
		limit = max(limit, expressions.SavedHops(c, defs))
		read := func(query string) error {
			rows, err := tx.Query(ctx, query)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var object string
				if err := rows.Scan(&object, &raw); err != nil {
					return err
				}
				limit = max(limit, expressions.ConditionHops(c, object, raw))
			}
			return rows.Err()
		}
		if views {
			if err := read("SELECT object_key,spec->'filter' FROM " + savedViews + " WHERE spec->'filter' IS NOT NULL"); err != nil {
				return err
			}
		}
		if outgoing {
			if err := read("SELECT object_key,trigger FROM " + outgoingRules + " WHERE active"); err != nil {
				return err
			}
		}
		if workflows {
			return read(`SELECT coalesce(v.definition->>'object',''),v.definition FROM ` + workflowVersions + ` v JOIN ` + workflowDrafts + ` d USING(key)
   WHERE (d.deleted_at IS NULL AND d.active=v.version) OR EXISTS(SELECT 1 FROM ` + workflowRuns + ` r WHERE r.key=v.key AND r.version=v.version AND r.status IN ('pending','running','waiting'))`)
		}
		return nil
	})
	return limit, err
}
