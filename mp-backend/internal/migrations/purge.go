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
	table := qualified(schema.ObjectTable(p.Object))
	// Exclude even a concurrent direct insert between the emptiness check
	// and DDL. Never convert a purge into a cascading drop.
	if _, err := tx.Exec(ctx, "LOCK TABLE ONLY "+table+" IN ACCESS EXCLUSIVE MODE"); err != nil {
		return err
	}
	selection := "SELECT FROM " + table
	ddl := "DROP TABLE " + table + " RESTRICT"
	if p.Field != "" {
		column := quoted(schema.AttributeColumn(p.Field))
		selection += " WHERE " + column + " IS NOT NULL"
		ddl = "ALTER TABLE " + table + " DROP COLUMN " + column + " RESTRICT"
	}
	var occupied bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS("+selection+")").Scan(&occupied); err != nil {
		return err
	}
	if occupied {
		return fmt.Errorf("%w: archive contains data", ErrInvalidModel)
	}
	if _, err := tx.Exec(ctx, ddl); err != nil {
		return err
	}
	b.definition = normalized
	return nil
}

type VerifyPurge func(context.Context, pgx.Tx, metadata.PurgeTarget) error
