package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/migrations"
)

// VerifyCatalog projects the same catalog as publication, without opening a
// write transaction or changing a pending schema plan.
func (s *Service) VerifyCatalog(ctx context.Context, c *metadata.Catalog) error {
	return schema.Publish(ctx, c, "", func(ctx context.Context, p schema.Publication) (string, error) {
		digest, err := migrations.Verify(ctx, s.sessionPool, p, func(ctx context.Context, tx pgx.Tx) error {
			return verifyPrivateStorage(ctx, tx, c)
		})
		if errors.Is(err, migrations.ErrMissingPublication) || errors.Is(err, migrations.ErrMigrationRequired) {
			return "", fmt.Errorf("%w: %w", publication.ErrMigrationRequired, err)
		}
		return digest, err
	})
}

func migrationNeeded(feature string) error {
	return fmt.Errorf("%w: %s", publication.ErrMigrationRequired, feature)
}

// The registration markers distinguish an older installation from a missing
// or replaced relation. Only after every marker exists may we run the regular
// identity checks for the installed stores. The transaction itself is READ ONLY.
func verifyPrivateStorage(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	if err := reconcileSystemUser(ctx, tx, false); err != nil {
		return err
	}
	markers := []string{
		"acl_revision", "api_key_store", "card_opening_migrated", "collaboration_store", "credential_stores", "credential_email_installed",
		"general_role_installed", "generated_stores", "login_guard_stores", "pending_role_acl_store",
		"pipeline_visit_store", "preferences_store", "push_store", "record_history_store",
		"record_layout_store", "record_lifecycle_store", "record_merge_store", "record_replay_store",
		"record_selection_store", "record_views_store", "role_keys_installed", "task_column_rules_store", "transfer_history_store", "upload_store",
		"upsert_conflict_store", "webhook_store", "outgoing_store", "outgoing_versions_store", "http_quota_store", "workflow_store", "workflow_action_store",
	}
	var missing string
	if err := tx.QueryRow(ctx, `SELECT coalesce((SELECT name FROM unnest($2::text[]) name
 WHERE NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname=name AND NOT attisdropped) LIMIT 1),'')`, accountRegistration, markers).Scan(&missing); err != nil {
		return err
	}
	if missing != "" {
		return migrationNeeded(missing)
	}
	var ready bool
	if err := tx.QueryRow(ctx, `SELECT
 EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='generation' AND NOT attisdropped)
 AND EXISTS(SELECT FROM pg_attribute WHERE attrelid=$2::regclass AND attname='placement_due' AND NOT attisdropped)
 AND to_regclass($3) IS NOT NULL AND to_regclass($4) IS NOT NULL`, recordKeys, recordUploads, taskState, recordFolders).Scan(&ready); err != nil {
		return err
	}
	if !ready {
		return migrationNeeded("API key generation, placement or tasks")
	}
	if err := checkAccountStores(ctx, tx, false); err != nil {
		return err
	}
	if _, err := checkSearchDocuments(ctx, tx, false); err != nil {
		return err
	}
	if err := checkRecordStore(ctx, tx, false); err != nil {
		return err
	}
	if err := verifyTrashMarkers(ctx, tx, c); err != nil {
		return err
	}
	if err := reconcileGeneralRole(ctx, tx); err != nil {
		return err
	}
	if err := checkCatalogRoles(ctx, tx, c, c.Definitions(), false); err != nil {
		return err
	}
	prior, err := legacyPolicies(ctx, tx)
	if err != nil {
		return err
	}
	if prior != nil {
		return migrationNeeded("legacy record ACL")
	}
	if _, err := recordACLRevision(ctx, tx); err != nil {
		return err
	}
	if err := reconcileGeneratedValues(ctx, tx, c, false); err != nil {
		return err
	}
	if err := tx.QueryRow(ctx, `SELECT count(*)=2
 AND to_regclass('mpcrm_records.lifecycle_expired') IS NOT NULL
 AND to_regclass('mpcrm_records.lifecycle_parent') IS NOT NULL
 AND to_regclass('mpcrm_records.record_stale_responses') IS NOT NULL
 AND to_regprocedure('mpcrm_records.decimal_product(numeric,numeric,numeric,boolean)') IS NOT NULL
 AND to_regprocedure('mpcrm_records.decimal_divide(numeric,numeric)') IS NOT NULL
 FROM pg_attribute WHERE attrelid=$1::regclass AND attname IN ('cascade_id','cascade_parent') AND NOT attisdropped`, lifecycle).Scan(&ready); err != nil {
		return err
	}
	if !ready {
		return migrationNeeded("record columns, indexes or SQL functions")
	}
	return nil
}
