package postgres

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

var rollbackPreview = errors.New("archive preview completed")

// A completed import may itself have installed objects or roles that would
// otherwise stop the publisher before it can check the registration row.
func (r *RecordRepository) InspectRestore(ctx context.Context, p access.Principal, base string) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		var applied bool
		if err := t.QueryRow(ctx, "SELECT archive_restored FROM "+accountRegistration+" WHERE singleton").Scan(&applied); err != nil {
			return err
		}
		if applied {
			return transfer.ErrRestoreAlreadyApplied
		}
		return nil
	})
}

// Diagnose a rejected claim under the same publication lock. An identity
// without a lifecycle row still blocks the restore and cannot qualify as trash.
func restoreBlocker(ctx context.Context, tx pgx.Tx, actor string) error {
	var applied, onlyTrashedTasks bool
	err := tx.QueryRow(ctx, `SELECT archive_restored,
 NOT EXISTS (SELECT FROM `+layouts+`)
 AND NOT EXISTS (SELECT FROM `+workflowDrafts+`)
 AND EXISTS (SELECT FROM `+accountIdentities+` WHERE id NOT IN ($1,$2,$3))
 AND NOT EXISTS (
   SELECT FROM `+accountIdentities+` i LEFT JOIN `+lifecycle+` l USING (id)
   WHERE i.id NOT IN ($1,$2,$3) AND (i.object_key <> 'Task' OR l.deleted_at IS NULL)
 )
 FROM `+accountRegistration+` WHERE singleton`, actor, access.SystemUserID, metadata.GeneralRoleID).Scan(&applied, &onlyTrashedTasks)
	switch {
	case err != nil:
		return err
	case applied:
		return transfer.ErrRestoreAlreadyApplied
	case onlyTrashedTasks:
		return transfer.ErrRestoreTaskTrash
	default:
		return transfer.ErrRestoreNotEmpty
	}
}

// PublishRestore accepts only a human administrator on a new installation.
// The exclusive publication lock protects both the emptiness check and all
// inserts. Install the role rows before the catalog verifies the new grants.
func (s *Service) PublishRestore(ctx context.Context, c *metadata.Catalog, base string, p access.Principal, plan *transfer.RestorePlan, apply bool) error {
	if base == "" || p.KeyID != "" || plan == nil {
		return records.ErrForbidden
	}
	var restore *recordTx
	var rows []transfer.ArchiveRow
	var files archiveFiles
	authorize := func(ctx context.Context, tx pgx.Tx) error {
		prior := s.recordModel.Load()
		if prior == nil || prior.cat.Digest() != base {
			return metadata.ErrRevisionConflict
		}
		if err := newRecordTx(ctx, tx, prior, p, records.GraphRules{}).authorizeImport(base); err != nil {
			return err
		}
		// A rollback (including preview) releases this claim. Successful
		// imports cannot be replayed after a lost response or a restart.
		tag, err := tx.Exec(ctx, `UPDATE `+accountRegistration+` SET archive_restored=true
 WHERE singleton AND NOT archive_restored
 AND NOT EXISTS (SELECT FROM `+accountIdentities+` WHERE id NOT IN ($1,$2,$3))
 AND NOT EXISTS (SELECT FROM `+layouts+`)
 AND NOT EXISTS (SELECT FROM `+workflowDrafts+`)`, p.SubjectID, access.SystemUserID, metadata.GeneralRoleID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return restoreBlocker(ctx, tx, p.SubjectID)
		}
		restore = newRecordTx(ctx, tx, s.buildRecordModel(c), p, records.GraphRules{})
		restore.suppressWorkflows = true
		if plan.AdministratorAvatar != nil {
			if err := restore.checkArchiveAvatar(plan, files.uploads != nil); err != nil {
				return err
			}
		}
		if files.uploads == nil {
			if err := transfer.PrepareTaskSettings(plan); err != nil {
				return err
			}
			var err error
			rows, err = plan.RecordRows(c)
			if err != nil {
				return err
			}
			files.bindings = plan.Attachments
		}
		return restore.insertArchiveRows(rows, true)
	}
	finish := func(tx pgx.Tx) error {
		if restore == nil {
			return records.ErrUnavailable
		}
		if err := restore.restoreRows(plan, rows); err != nil {
			return err
		}
		// Ordinary formulas already have validated source columns. Restore
		// their historical values and rebuild only inferred result caches.
		steps := slices.DeleteFunc(changedComputations(c, nil), func(s calculationStep) bool { return len(s.columns) != 0 })
		if err := rebuildComputations(ctx, tx, c, steps); err != nil {
			return err
		}
		// Archive rows bypass the ordinary record journal.
		if err := prepareSearchDocuments(ctx, tx, nil, c); err != nil {
			return err
		}
		if err := restore.restorePresentation(plan.Presentation); err != nil {
			return err
		}
		if err := restore.restoreCollaboration(plan); err != nil {
			return err
		}
		if err := restore.bindArchiveFiles(&files, s.restoreFiles); err != nil {
			return err
		}
		if err := restore.restoreWorkflows(plan.Sections); err != nil {
			return err
		}
		if err := verifyTrashMarkers(ctx, tx, c); err != nil {
			return err
		}
		if !apply || len(files.bindings) > 0 && files.uploads == nil {
			return rollbackPreview
		}
		return finishTransfer(ctx, tx, p, transfer.Totals{
			Objects: len(plan.Objects), Catalogs: len(plan.Catalogs), Records: plan.Count, Warnings: len(plan.Warnings),
		}, "")
	}
	publish := func() error {
		return s.publishCatalog(ctx, c, false, base, catalogOperation{importRows: finish}, authorize)
	}
	err := publish()
	if !errors.Is(err, rollbackPreview) {
		return err
	}
	if !apply {
		return nil
	}
	// Archives with files require a complete validation pass before writing
	// any bytes. Recheck authorization, the revision and the empty destination
	// under the publication lock after the outside-transaction uploads.
	if err = s.stageArchiveFiles(ctx, p, &files); err == nil {
		err = publish()
	}
	if err != nil {
		s.expireArchiveFiles(ctx, p, &files)
	}
	return err
}
