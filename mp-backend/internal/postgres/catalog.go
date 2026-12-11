package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

// PublishCatalog owns the SQL transaction and the seed it commits. Keep
// metadata publication independent of IAM's guarded session table and OID.
func (s *Service) PublishCatalog(ctx context.Context, c *metadata.Catalog, allowInstall bool) error {
	return s.PublishCatalogExpected(ctx, c, allowInstall, "")
}

// PublishCatalogExpected saves only if the database still holds the revision
// observed by the caller. An empty expectation is reserved for startup and CLI replay.
func (s *Service) PublishCatalogExpected(ctx context.Context, c *metadata.Catalog, allowInstall bool, expected string) error {
	return s.publishCatalog(ctx, c, allowInstall, expected, nil)
}

func (s *Service) PublishObjectACL(ctx context.Context, c *metadata.Catalog, expected string, p iam.Principal, object string) error {
	return s.publishCatalog(ctx, c, false, expected, func(ctx context.Context, tx pgx.Tx) error { return validateAdminPolicy(ctx, tx, c, p, object) })
}

func (s *Service) publishCatalog(ctx context.Context, c *metadata.Catalog, allowInstall bool, expected string, authorize func(context.Context, pgx.Tx) error) error {
	if c == nil {
		return fmt.Errorf("%w: missing catalog", metadata.ErrInvalidChange)
	}
	model, err := schema.Project(c)
	if err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	defs := c.Definitions()
	definition, err := json.Marshal(defs)
	if err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	_, err = migrations.ApplyExpected(ctx, s.sessionPool, model, definition, checkCatalogChange, func(ctx context.Context, tx pgx.Tx, first bool) error {
		if first && !allowInstall {
			return errors.New("installed CRM schema is missing; restore the database")
		}
		if err := reconcileSystemUser(ctx, tx, first); err != nil {
			return err
		}
		if err := reconcileAccounts(ctx, tx, first); err != nil {
			return err
		}
		if err := reconcileRecordStore(ctx, tx); err != nil {
			return err
		}
		if err := reconcileGeneralRole(ctx, tx); err != nil {
			return err
		}
		if authorize != nil {
			if err := authorize(ctx, tx); err != nil {
				return err
			}
		}
		roles := map[string]bool{}
		for object := range defs.Objects {
			policy, _ := c.ObjectACL(object)
			for _, grant := range policy.Grants {
				roles[grant.RoleID] = true
			}
		}
		if err := validatePolicyRoles(ctx, tx, roles, false); err != nil {
			if errors.Is(err, records.ErrInvalid) {
				return fmt.Errorf("%w: ACL references an unknown role: %w", metadata.ErrInvalidChange, err)
			}
			return err
		}
		if err := ensureRecordACL(ctx, tx, c); err != nil {
			return err
		}
		if !first {
			// A later edit may restore the same effective digest. A receipt must
			// still see the intervening change of authorization.
			var changed bool
			if err := tx.QueryRow(ctx, `SELECT coalesce(definition->>'aclDigest','') <> $1 FROM mpcrm_data.publication_state WHERE singleton`, defs.ACLDigest).Scan(&changed); err != nil {
				return err
			}
			if changed {
				return bumpRecordACLRevision(ctx, tx)
			}
		}
		return nil
	}, expected)
	switch {
	case !allowInstall && errors.Is(err, migrations.ErrMissingPublication):
		return errors.New("installed CRM schema is missing; restore the database")
	case errors.Is(err, migrations.ErrPublicationConflict):
		return fmt.Errorf("%w: %w", metadata.ErrRevisionConflict, err)
	case errors.Is(err, migrations.ErrInvalidModel):
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	default:
		return err
	}
}

func checkCatalogChange(previous, next []byte) error {
	if err := schema.CheckTransition(previous, next); err != nil {
		// A stored definition from an unsupported version is an installation failure.
		if _, storedErr := metadata.DecodeDefinitions(previous); storedErr != nil {
			return fmt.Errorf("unreadable accepted catalog: %w", storedErr)
		}
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	return nil
}

// CatalogPublication returns the current global digest without applying source files or DDL.
func (s *Service) CatalogPublication(ctx context.Context) (string, error) {
	return migrations.CurrentPublication(ctx, s.sessionPool)
}
