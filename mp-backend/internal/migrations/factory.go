package migrations

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/schema"
)

type factoryUpgrades struct {
	tags            schema.TagUpgrade
	taskDescription bool
}

// Verify and Apply use the same normalized baseline. Only Apply executes
// the conversions, after the remaining catalog has passed planning.
func (b *baseline) prepareFactoryUpgrades(p schema.Publication, digest string) (factoryUpgrades, error) {
	var upgrades factoryUpgrades
	if !b.exists || b.digest == digest || p.CheckTransition == nil || p.PrepareColumns == nil {
		return upgrades, nil
	}
	var err error
	b.definition, upgrades.tags, err = b.model.PrepareTagUpgrade(b.definition, p.Definition, p.Model)
	if err == nil {
		b.definition, upgrades.taskDescription, err = b.model.PrepareTaskDescriptionUpgrade(b.definition, p.Definition, p.Model)
	}
	if err != nil {
		return upgrades, fmt.Errorf("%w: %w", ErrInvalidModel, err)
	}
	return upgrades, nil
}

// The exclusive table lock and the publication transaction cover both the
// type change and document validation. Intermediate JSON strings never become
// visible to readers. Preserve SQL NULLs and include soft-deleted tasks.
func convertTaskDescriptions(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, `ALTER TABLE mpcrm_data.obj_task
		ALTER COLUMN a_description TYPE jsonb USING to_jsonb(a_description)`); err != nil {
		return err
	}
	var after *string
	for {
		rows, err := tx.Query(ctx, `SELECT id::text, a_description #>> '{}'
			FROM mpcrm_data.obj_task WHERE a_description IS NOT NULL AND ($1::uuid IS NULL OR id > $1)
			ORDER BY obj_task.id LIMIT 32`, after)
		if err != nil {
			return err
		}
		var batch pgx.Batch
		for rows.Next() {
			var id, text string
			if err := rows.Scan(&id, &text); err != nil {
				rows.Close()
				return err
			}
			doc, err := document.FromPlainText(text)
			if err != nil {
				rows.Close()
				return fmt.Errorf("%w: task %s: %w", ErrInvalidModel, id, err)
			}
			batch.Queue("UPDATE mpcrm_data.obj_task SET a_description=$1 WHERE id=$2", doc, id)
			after = &id
		}
		if err := rows.Err(); err != nil || batch.Len() == 0 {
			return err
		}
		if err := tx.SendBatch(ctx, &batch).Close(); err != nil {
			return err
		}
	}
}
