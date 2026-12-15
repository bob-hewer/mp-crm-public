package migrations

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
)

func (e Executor) purgeArchive(ctx context.Context, tx pgx.Tx, b *baseline, next []byte) error {
	p := *e.Purge
	if e.BeforePurge == nil || e.Prepared != nil {
		return ErrInvalidModel
	}
	normalized, err := b.model.PreparePurge(b.definition, next, p)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidModel, err)
	}
	if err := e.BeforePurge(ctx, tx, p); err != nil {
		return err
	}
	var column string
	if p.Field != "" {
		column = schema.AttributeColumn(p.Field)
	}
	if err := dropEmpty(ctx, tx, schema.ObjectTable(p.Object), column); err != nil {
		return err
	}
	b.definition = normalized
	return nil
}

func dropEmpty(ctx context.Context, tx pgx.Tx, name, column string) error {
	table := qualified(name)
	// Exclude even a concurrent direct insert between the emptiness check
	// and DDL. Never convert a purge into a cascading drop.
	if _, err := tx.Exec(ctx, "LOCK TABLE ONLY "+table+" IN ACCESS EXCLUSIVE MODE"); err != nil {
		return err
	}
	selection := "SELECT FROM " + table
	ddl := "DROP TABLE " + table + " RESTRICT"
	if column != "" {
		column = quoted(column)
		selection += " WHERE " + column + " IS NOT NULL"
		ddl = "ALTER TABLE " + table + " DROP COLUMN " + column + " RESTRICT"
	}
	var occupied bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS("+selection+")").Scan(&occupied); err != nil {
		return err
	}
	if occupied {
		return fmt.Errorf("%w: cannot remove occupied storage on %s", ErrInvalidModel, name)
	}
	if _, err := tx.Exec(ctx, ddl); err != nil {
		return err
	}
	return nil
}

// Verify and Apply use the same normalized baseline. Only Apply executes
// the approved drops, after the remaining catalog has passed planning.
func (b *baseline) prepareTagUpgrade(p schema.Publication, digest string) (schema.TagUpgrade, error) {
	if !b.exists || b.digest == digest || p.CheckTransition == nil || p.PrepareColumns == nil {
		return schema.TagUpgrade{}, nil
	}
	normalized, upgrade, err := b.model.PrepareTagUpgrade(b.definition, p.Definition, p.Model)
	if err != nil {
		return schema.TagUpgrade{}, fmt.Errorf("%w: %w", ErrInvalidModel, err)
	}
	b.definition = normalized
	return upgrade, nil
}

type VerifyPurge func(context.Context, pgx.Tx, metadata.PurgeTarget) error
