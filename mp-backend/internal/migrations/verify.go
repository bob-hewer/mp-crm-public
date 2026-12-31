package migrations

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/schema"
)

var ErrMigrationRequired = errors.New("unapplied catalog migration")

// Verify checks the committed projection and its private stores in a read-only
// transaction. A stage belongs to a background job. loadBaseline validates its
// extra physical bindings, but it does not change the active projection.
func Verify(ctx context.Context, pool *pgxpool.Pool, p schema.Publication, inspect func(context.Context, pgx.Tx) error) (string, error) {
	if pool == nil {
		return "", errors.New("metadata verification requires a PostgreSQL pool")
	}
	digest := digestOf(p.Definition)
	err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := lockPublication(ctx, tx); err != nil {
			return err
		}
		previous, err := loadBaseline(ctx, tx, false)
		if err != nil {
			return err
		}
		if !previous.exists {
			return ErrMissingPublication
		}
		model := p.Model
		model.RetainArchivedColumns(previous.model)
		if _, err := previous.prepareFactoryUpgrades(p, digest); err != nil {
			return err
		}
		if err := previous.checkProjection(&model, p.Definition, digest, p.CheckTransition); err != nil {
			return err
		}
		if previous.digest != digest {
			return fmt.Errorf("%w: catalog definition changed", ErrMigrationRequired)
		}
		previous.model.Stage = nil
		if previous.model.Version < model.Version {
			return fmt.Errorf("%w: storage projection %d needs version %d", ErrMigrationRequired, previous.model.Version, model.Version)
		}
		changes, err := schema.Plan(previous.model, model)
		if err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidModel, err)
		}
		if len(changes) != 0 {
			return errors.New("accepted physical bindings differ from the current catalog")
		}
		if inspect != nil {
			return inspect(ctx, tx)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return digest, nil
}
