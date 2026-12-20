package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

// CanAccessResource resolves a browser user's permission against the active
// SQL publication. API callers must additionally present a purpose-specific key scope.
func (r *RecordRepository) CanAccessResource(ctx context.Context, p iam.Principal, namespace, resource, action string) (bool, error) {
	return r.resourceAccess(ctx, p, namespace, resource, action, "")
}

func (r *RecordRepository) resourceAccess(ctx context.Context, p iam.Principal, namespace, resource, action, keyScope string) (bool, error) {
	var allowed bool
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		allowed, err = checkResource(t.ctx, t.Tx, t.cat, t.actor, namespace, resource, action, keyScope)
		return err
	})
	return allowed && err == nil, err
}

func checkResource(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, p iam.Principal, namespace, resource, action, keyScope string) (bool, error) {
	if (p.KeyID == "") != (keyScope == "") {
		return false, iam.ErrInvalidCredential
	}
	if err := authorizePrincipal(ctx, tx, p, keyScope); err != nil {
		if errors.Is(err, records.ErrForbidden) {
			return false, nil
		}
		return false, err
	}
	if !c.ValidResourceAction(namespace, resource, action) {
		return false, nil
	}
	m, err := loadActorMembership(ctx, tx, p)
	if err != nil {
		return false, err
	}
	if namespace == "admin" {
		return c.AllowsSetting(resource, action, *m), nil
	}
	return c.AllowsResource(namespace, resource, action, *m), nil
}

type catalogSnapshot func() *metadata.Catalog

// Settings transactions hold the accepted revision and ACL membership stable
// through the operation. Membership changes bump acl_revision before commit.
func requireSettings(ctx context.Context, tx pgx.Tx, snapshot catalogSnapshot, p iam.Principal, resource, action string, denied error) error {
	if snapshot == nil {
		return records.ErrUnavailable
	}
	digest, err := migrations.RecordPublication(ctx, tx)
	if err != nil {
		return err
	}
	c := snapshot()
	if c == nil || c.Digest() != digest {
		return records.ErrUnavailable
	}
	return requirePublishedSettings(ctx, tx, c, p, resource, action, denied)
}

// The caller holds the publication lock and has verified c against the accepted digest.
func requirePublishedSettings(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, p iam.Principal, resource, action string, denied error) error {
	var revision int64
	if err := tx.QueryRow(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton FOR SHARE").Scan(&revision); err != nil {
		return err
	}
	allowed, err := checkResource(ctx, tx, c, p, "admin", resource, action, "")
	if err != nil {
		return err
	}
	if !allowed {
		return denied
	}
	return nil
}
