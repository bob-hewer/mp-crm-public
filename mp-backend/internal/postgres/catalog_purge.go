package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
)

// PurgeCatalogMember accepts no browser principal. Only the operator's
// private catalog command may request this narrowly scoped migration.
func (s *Service) PurgeCatalogMember(ctx context.Context, next *metadata.Catalog, expected string, p metadata.PurgeTarget) error {
	active := s.recordModel.Load()
	if active == nil || expected == "" || active.cat.Digest() != expected {
		return metadata.ErrRevisionConflict
	}
	if !active.cat.CanPurge(p) {
		return metadata.ErrChangeForbidden
	}
	return s.publishCatalog(ctx, next, false, expected, catalogOperation{purge: &p}, nil)
}

// The exclusive publication lock prevents new record transactions. Reject
// durable references even if the primary value has already been cleared.
func verifyPurgeReferences(ctx context.Context, tx pgx.Tx, p metadata.PurgeTarget) error {
	var blocked bool
	err := tx.QueryRow(ctx, `SELECT
 EXISTS(SELECT FROM `+recordChanges+` WHERE object_key=$1 AND ($2='' OR values_before->'columns' ? $2 OR values_after->'columns' ? $2)) OR
 EXISTS(SELECT FROM `+recordUploads+` WHERE object_key=$1 AND ($2='' OR field_key=$2)) OR
 EXISTS(SELECT FROM `+numberCounters+` WHERE object_key=$1 AND ($2='' OR field_key=$2)) OR
 EXISTS(SELECT FROM `+draftReservations+` WHERE object_key=$1 AND ($2='' OR field_key=$2)) OR
 EXISTS(SELECT FROM `+recordSelections+` WHERE object_key=$1 AND (expires_at>now() OR job_id IS NOT NULL)) OR
 EXISTS(SELECT FROM `+accountIdentities+` WHERE object_key=$1 AND $2='') OR
 EXISTS(SELECT FROM `+viewPreferences+` WHERE object_key=$1 AND $2='') OR
 EXISTS(SELECT FROM `+upsertConflicts+` WHERE object_key=$1 AND ($2='' OR values ? $2)) OR
 EXISTS(SELECT FROM `+recordMerges+` WHERE object_key=$1 AND $2='') OR
 EXISTS(SELECT FROM mpcrm_jobs.jobs WHERE state IN ('queued','running') AND (payload->>'object'=$1 OR payload->'objects'->$1 IS NOT NULL)) OR
 EXISTS(SELECT FROM mpcrm_jobs.schedules WHERE payload->>'object'=$1)`, p.Object, p.Field).Scan(&blocked)
	if err != nil {
		return err
	}
	if blocked {
		return fmt.Errorf("%w: archive still has data or references", metadata.ErrInvalidChange)
	}
	return nil
}
