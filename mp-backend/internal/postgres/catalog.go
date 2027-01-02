package postgres

import (
	"context"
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
	return s.publishCatalog(ctx, c, allowInstall, expected, catalogOperation{}, nil)
}

func (s *Service) PublishObjectACL(ctx context.Context, c *metadata.Catalog, expected string, p iam.Principal, object string) error {
	if expected == "" {
		return metadata.ErrRevisionConflict
	}
	return s.publishCatalog(ctx, c, false, expected, catalogOperation{aclObject: object}, func(ctx context.Context, tx pgx.Tx) error { return validateAdminPolicy(ctx, tx, c, p, object) })
}

func (s *Service) PublishRoleDefinition(ctx context.Context, c *metadata.Catalog, expected string, p iam.Principal, key string) error {
	return s.publishCatalog(ctx, c, false, expected, catalogOperation{}, func(ctx context.Context, tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, p, records.ErrForbidden); err != nil {
			return err
		}
		var exists bool
		err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+objectTable("Role")+" r JOIN "+lifecycle+" l ON l.id=r.id AND l.deleted_at IS NULL WHERE r."+attr("key")+"=$1)", key).Scan(&exists)
		if err != nil {
			return err
		}
		if !exists {
			return records.ErrNotFound
		}
		return nil
	})
}

// PublishObjectDefinitions authorizes a browser definition save against the
// previous publication while its lock is held, before the next digest is installed.
func (s *Service) PublishObjectDefinitions(ctx context.Context, c *metadata.Catalog, expected string, p iam.Principal, retypes ...metadata.RetypeConfirmation) error {
	return s.publishObjects(ctx, c, expected, p, catalogOperation{}, retypes...)
}

func (s *Service) publishObjects(ctx context.Context, c *metadata.Catalog, expected string, p iam.Principal, operation catalogOperation, retypes ...metadata.RetypeConfirmation) error {
	if expected == "" {
		return metadata.ErrRevisionConflict
	}
	operation.scheduleEditor = &p
	return s.publishCatalog(ctx, c, false, expected, operation, func(ctx context.Context, tx pgx.Tx) error {
		// The migration executor matched expected under the exclusive
		// publication lock. Grants introduced by c cannot authorize this save.
		prior := s.recordModel.Load()
		if prior == nil || prior.cat.Digest() != expected {
			return records.ErrUnavailable
		}
		if !c.HasSameACLOverrides(prior.cat) {
			return records.ErrForbidden
		}
		return requireProtectionEditor(ctx, tx, p, prior.cat, c)
	}, retypes...)
}

// A metadata update grant allows authoring definitions. Only a live human
// administrator can delete objects, change ownership, protect fields, edit
// Kanban column rules or scope task fields to private lists and boards.
// Check the effective catalog even when a full document omits a previous flag.
func requireProtectionEditor(ctx context.Context, tx pgx.Tx, actor iam.Principal, active, next *metadata.Catalog) error {
	resources := next.ChangedSettings(active)
	if len(resources) == 0 {
		resources = []string{"metadata"}
	}
	for _, resource := range resources {
		if err := requirePublishedSettings(ctx, tx, active, actor, resource, "update", records.ErrForbidden); err != nil {
			return err
		}
	}
	if !next.HasSameAdminSettings(active) {
		if err := lockAdministrator(ctx, tx, actor, records.ErrForbidden); err != nil {
			return err
		}
		if err := validateTaskFieldTargets(ctx, tx, active, next); err != nil {
			return err
		}
	}
	return verifyStandardArchives(ctx, tx, active, next)
}

type catalogOperation struct {
	scheduleEditor *iam.Principal
	aclObject      string
	importRows     func(pgx.Tx) error
	prepared       *schemaActivation
	purge          *metadata.PurgeTarget
}

func (s *Service) publishCatalog(ctx context.Context, c *metadata.Catalog, allowInstall bool, expected string, operation catalogOperation, authorize func(context.Context, pgx.Tx) error, retypes ...metadata.RetypeConfirmation) error {
	prepared := operation.prepared
	reconcile := func(ctx context.Context, tx pgx.Tx, first bool) error {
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
		if err := verifyTrashMarkers(ctx, tx, c); err != nil {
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
		defs := c.Definitions()
		if err := scheduleLabelChanges(ctx, tx, defs); err != nil {
			return err
		}
		if err := checkCatalogRoles(ctx, tx, c, defs, true); err != nil {
			return err
		}
		if err := ensureRecordACL(ctx, tx, c); err != nil {
			return err
		}
		var priorACLRevision int64
		if len(c.InitializedRoles()) != 0 {
			var err error
			priorACLRevision, err = recordACLRevision(ctx, tx)
			if err != nil {
				return err
			}
		}
		rebuild := first
		var changed, upgradeOrder bool
		var previousDigest string
		if !first {
			// A later edit may restore the same effective digest. A receipt must
			// still see the intervening change of authorization.
			if err := tx.QueryRow(ctx, `SELECT coalesce(definition->>'aclDigest','') <> $1, digest, coalesce((model->>'version')::integer,0)<$2 FROM mpcrm_data.publication_state WHERE singleton`, defs.ACLDigest, schema.RelationOrderVersion).Scan(&changed, &previousDigest, &upgradeOrder); err != nil {
				return err
			}
			rebuild = upgradeOrder || previousDigest != c.Digest()
			if changed {
				if err := bumpRecordACLRevision(ctx, tx); err != nil {
					return err
				}
			}
		}
		if err := completeRolePublication(ctx, tx, c, expected, priorACLRevision); err != nil {
			return err
		}
		if err := reconcileGeneratedValues(ctx, tx, c, rebuild && prepared == nil); err != nil {
			return err
		}
		var old *metadata.Catalog
		if rebuild && prepared == nil {
			if !first {
				var err error
				old, err = s.previousCalculations(ctx, tx, previousDigest)
				if err != nil {
					return err
				}
				if err := verifyArchiveViews(ctx, tx, old, c, operation.purge); err != nil {
					return err
				}
				if err := upgradeBoardBooking(ctx, tx, old, defs.Objects["TaskBoard"]); err != nil {
					return err
				}
				if err := upgradeTaskSnapshots(ctx, tx, old, defs.Objects["Task"]); err != nil {
					return err
				}
			}
			prior := old
			if upgradeOrder {
				prior = nil
			} // Existing ordered calculations may reflect a former query plan.
			if err := rebuildComputations(ctx, tx, c, changedComputations(c, prior)); err != nil {
				return err
			}
		}
		installed, err := checkSearchDocuments(ctx, tx, true)
		if err != nil {
			return err
		}
		if !installed {
			old = nil
		}
		if rebuild || !installed {
			if err := prepareSearchDocuments(ctx, tx, old, c); err != nil {
				return err
			}
		}
		if err := storeCatalogSources(ctx, tx, c); err != nil {
			return err
		}
		var imported error
		if operation.importRows != nil {
			imported = operation.importRows(tx)
			if imported != nil && !errors.Is(imported, rollbackPreview) {
				return imported
			}
		}
		if err := reconcileWorkflowAssignments(ctx, tx, c); err != nil {
			return err
		}
		// An archive can supply its own boards. Resolve missing owners only
		// after those records and their links are present. Exercise the same
		// inserts before rolling back a successful archive preview.
		if err := reconcileTaskBoards(ctx, tx, c); err != nil {
			return err
		}
		if imported != nil {
			return imported
		}
		if changed && operation.importRows == nil {
			if err := s.reconcileTaskAccess(ctx, tx, c, previousDigest); err != nil {
				return err
			}
		}
		if operation.scheduleEditor != nil {
			if err := s.activateContactPairs(ctx, tx, s.recordModel.Load().cat, c, *operation.scheduleEditor); err != nil {
				return err
			}
			if err := s.upgradeRootSchedules(ctx, tx, s.recordModel.Load().cat, c, *operation.scheduleEditor); err != nil {
				return err
			}
		}
		if prepared != nil {
			return prepared.finish(ctx, tx)
		}
		return nil
	}
	executor := migrations.Executor{Pool: s.sessionPool, Reconcile: reconcile, Purge: operation.purge, BeforePurge: verifyPurgeReferences}
	if operation.aclObject != "" {
		prior := s.recordModel.Load()
		if prior != nil && prior.cat.Digest() == expected && c.OnlyObjectACLChanged(prior.cat, operation.aclObject) {
			executor.ReconcileACL = func(ctx context.Context, tx pgx.Tx) error {
				if err := verifyPolicyStores(ctx, tx); err != nil {
					return err
				}
				if err := authorize(ctx, tx); err != nil {
					return err
				}
				roles := map[string]bool{}
				for _, pipeline := range prior.pipelines {
					for _, graph := range pipeline.Variants() {
						for _, transition := range graph.Transitions {
							for _, role := range transition.Roles {
								roles[role] = true
							}
						}
					}
				}
				if err := checkGrantReferences(ctx, tx, c, prior.defs, roles); err != nil {
					return err
				}
				if err := ensureRecordACL(ctx, tx, c); err != nil {
					return err
				}
				if c.Digest() != expected {
					if err := bumpRecordACLRevision(ctx, tx); err != nil {
						return err
					}
					if err := s.reconcileTaskAccess(ctx, tx, c, expected); err != nil {
						return err
					}
				}
				return storeCatalogSources(ctx, tx, c)
			}
		}
	}
	if prepared != nil {
		executor.Prepared = prepared.stage
		executor.BeforeActivation = prepared.check
	}
	err := schema.Publish(ctx, c, expected, executor.Apply, retypes...)
	switch {
	case !allowInstall && errors.Is(err, migrations.ErrMissingPublication):
		return errors.New("installed CRM schema is missing; restore the database")
	case errors.Is(err, migrations.ErrPublicationConflict):
		return fmt.Errorf("%w: %w", metadata.ErrRevisionConflict, err)
	case errors.Is(err, migrations.ErrInvalidModel):
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, catalogConstraintIssue(c, err))
	default:
		return err
	}
}

func catalogConstraintIssue(c *metadata.Catalog, err error) error {
	var constraint *migrations.UniqueConstraintError
	if !errors.As(err, &constraint) {
		return err
	}
	for object := range c.RecordObjects() {
		if schema.ObjectTable(object) != constraint.Table {
			continue
		}
		code := "unique_conflict"
		if constraint.SQLState == "54000" {
			code = "index_value_too_large"
		}
		for _, key := range schema.CompositeKeys(c, object) {
			if key.Constraint == constraint.Constraint {
				return metadata.AtObjectSource(object, metadata.AtSourcePath(c.IndexPath(object, key.Fields), metadata.InvalidSetting(code, nil, err)))
			}
		}
		for _, idx := range c.Indexes(object).Fields {
			key := schema.ComparisonKey(c, object, []string{idx.Field})
			name := schema.IndexName(constraint.Table, "lookup", key.Columns...)
			if idx.Unique {
				name, _ = schema.UniqueFieldConstraint(c, object, idx.Field)
			}
			if name == constraint.Constraint {
				return metadata.AtObjectSource(object, metadata.AtSourcePath(c.IndexPath(object, key.Fields), metadata.InvalidSetting(code, nil, err)))
			}
		}
	}
	return err
}

// CatalogPublication returns the current global digest without applying source files or DDL.
func (s *Service) CatalogPublication(ctx context.Context) (string, error) {
	return migrations.CurrentPublication(ctx, s.sessionPool)
}

func checkCatalogRoles(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, defs metadata.Definitions, migrate bool) error {
	roles := map[string]bool{}
	if err := checkPipelines(ctx, tx, c, defs, roles, migrate); err != nil {
		return err
	}
	return checkGrantReferences(ctx, tx, c, defs, roles)
}

func checkGrantReferences(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, defs metadata.Definitions, roles map[string]bool) error {
	for _, id := range c.ResourceRoleIDs() {
		roles[id] = true
	}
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
	return nil
}
