package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/migrations"
)

var _ transfer.SystemRepository = (*RecordRepository)(nil)

func (r *RecordRepository) ExportSystem(ctx context.Context, p access.Principal, password string) (transfer.SystemPackage, error) {
	var data systemSnapshot
	var totals transfer.Totals
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeTransfer(); err != nil {
			return err
		}
		var raw []byte
		if err := t.QueryRow(ctx, "SELECT model FROM mpcrm_data.publication_state WHERE singleton").Scan(&raw); err != nil {
			return err
		}
		model, err := schema.DecodeModel(raw)
		if err != nil {
			return err
		}
		if err = verifyPrivateStorage(ctx, t.Tx, t.cat); err != nil {
			return err
		}
		data, err = readSystem(ctx, t.Tx, t.cat, model)
		if err != nil {
			return err
		}
		if len(data.Tables[recordUploads]) > 0 {
			if err = t.fileGrant("read"); err != nil {
				return err
			}
		}
		totals = systemTotals(t.cat, data)
		return data.validate(model)
	})
	if err != nil {
		return transfer.SystemPackage{}, err
	}
	if err = data.collectFiles(ctx, r.system.restoreFiles); err != nil {
		return transfer.SystemPackage{}, err
	}
	if err = data.rewrapWebhooks(r.outgoing, true); err != nil {
		return transfer.SystemPackage{}, err
	}
	out, err := sealSystem(ctx, password, data)
	out.Totals = totals
	return out, err
}

func systemTotals(c *metadata.Catalog, data systemSnapshot) transfer.Totals {
	defs := c.Definitions()
	return transfer.Totals{Objects: len(defs.Objects), Catalogs: len(defs.OptionCatalogs), Records: len(data.Tables[systemIdentityTable])}
}

func (r *RecordRepository) ImportSystem(ctx context.Context, p access.Principal, in transfer.SystemImport, publisher transfer.SystemPublisher) (transfer.NativeReview, error) {
	var review transfer.NativeReview
	data, err := openSystem(ctx, in)
	if err != nil {
		return review, err
	}
	if err = data.checkFiles(ctx, r.system.restoreFiles); err != nil {
		return review, err
	}
	if err = data.rewrapWebhooks(r.outgoing, false); err != nil {
		return review, err
	}
	if len(data.Files) > 0 && in.Digest != "" {
		var claims archiveFiles
		defer r.system.expireArchiveFiles(ctx, p, &claims)
		if _, err = r.publishSystem(ctx, p, in, publisher, data, false); err != nil {
			return review, err
		}
		if err = r.stageSystemFiles(ctx, p, data, in.Choices, &claims); err != nil {
			return review, err
		}
	}
	return r.publishSystem(ctx, p, in, publisher, data, in.Digest != "")
}

func (r *RecordRepository) publishSystem(ctx context.Context, p access.Principal, in transfer.SystemImport, publisher transfer.SystemPublisher, data systemSnapshot, apply bool) (transfer.NativeReview, error) {
	var review transfer.NativeReview
	err := publisher.WithSystemPublication(ctx, func(active *metadata.Catalog) (*metadata.Catalog, error) {
		var next *metadata.Catalog
		err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
			if _, err := r.system.SessionRepository().checkData(ctx, tx, true); err != nil {
				return err
			}
			var sessions string
			if err := tx.QueryRow(ctx, "SELECT quote_ident(current_schema())||'.mpcrm_web_sessions'").Scan(&sessions); err != nil {
				return err
			}
			prior, err := migrations.LockSystem(ctx, tx, active.Digest())
			if err != nil {
				return err
			}
			names := systemNames(prior)
			if _, err := tx.Exec(ctx, "LOCK TABLE "+strings.Join(names, ", ")+" IN SHARE ROW EXCLUSIVE MODE"); err != nil {
				return err
			}
			t := newRecordTx(ctx, tx, r.modelFor(active), p, r.rules)
			if err = t.authorizeTransfer(); err != nil {
				return err
			}
			if len(data.Files) > 0 {
				for _, op := range []string{"read", "write"} {
					if err = t.fileGrant(op); err != nil {
						return err
					}
				}
			}
			var busy bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM mpcrm_jobs.jobs WHERE state='running' AND group_id<>'storage' AND subject_id<>'')").Scan(&busy); err != nil {
				return err
			}
			if busy {
				return systemError("busy")
			}
			local, err := readSystem(ctx, tx, active, prior)
			if err != nil {
				return err
			}
			raw, err := data.compile(active)
			if err != nil {
				return err
			}
			original, err := schema.Project(raw)
			if err != nil {
				return err
			}
			if err = data.includeHistory(&original); err != nil {
				return err
			}
			if err = data.validate(original); err != nil {
				return err
			}
			review, err = systemReview(active, raw, local, data, p, in)
			if err != nil {
				return err
			}
			var diffs []transfer.Difference
			data.Custom, diffs, err = mergeSystemDocuments(active, raw, local.Custom, data.Custom, in.Choices)
			if err != nil {
				return err
			}
			for _, diff := range diffs {
				appendSystemDifference(&review.Differences, diff)
			}
			if err = data.chooseRows(active, local, in.Choices); err != nil {
				return err
			}
			next, err = data.compile(active)
			if err != nil {
				return err
			}
			if err = data.alignModel(next, local, in.Choices); err != nil {
				return err
			}
			review.Losses = &transfer.Losses{Objects: []string{}, Fields: []string{}, Records: map[string][]string{}}
			if local.initialInstallation() {
				review.Differences = nil
			} else {
				effective := &transfer.NativeReview{Losses: review.Losses}
				systemDifferences(active, next, local, data, effective)
				systemSettings(local, data, effective)
			}
			if in.Digest != "" && in.Digest != review.Digest {
				return records.ErrConflict
			}
			err = schema.Publish(ctx, next, active.Digest(), func(ctx context.Context, pub schema.Publication) (string, error) {
				if err := data.includeHistory(&pub.Model); err != nil || pub.Model.CheckRetired(pub.Definition) != nil {
					return "", systemError("incompatible")
				}
				if err := data.validate(pub.Model); err != nil {
					return "", err
				}
				if err := clearSystem(ctx, tx); err != nil {
					return "", err
				}
				return migrations.ReplaceSystem(ctx, tx, prior, pub, func() error { return writeSystem(ctx, tx, pub.Model, data.Tables) })
			})
			if err != nil {
				return err
			}
			if err = r.verifySystemWebhooks(t, next, data.Tables); err != nil {
				return err
			}
			// The final graph can combine a formula or an input with values
			// from the other installation. Rebuild in dependency order using
			// the publication path, which preserves existing snapshot identity.
			if len(in.Choices) > 0 {
				if err = rebuildComputations(ctx, tx, next, changedComputations(next, nil)); err != nil {
					return systemError("dependency")
				}
			}
			if err = validateSystem(ctx, tx, next); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "SET CONSTRAINTS ALL IMMEDIATE"); err != nil {
				return err
			}
			if err = bindSystemFiles(ctx, tx, next, data, apply); err != nil {
				return err
			}
			if !apply {
				return rollbackPreview
			}
			if _, err = tx.Exec(ctx, "UPDATE "+sessions+" SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL"); err != nil {
				return err
			}
			if err = systemReceipt(ctx, tx, p, systemTotals(next, data)); err != nil {
				return err
			}
			review.Revision, review.Digest = next.Digest(), ""
			return nil
		})
		if errors.Is(err, rollbackPreview) {
			return nil, nil
		}
		return next, err
	})

	var conflict *pgconn.PgError
	if errors.As(err, &conflict) {
		switch conflict.Code[:2] {
		case "22", "23":
			return transfer.NativeReview{}, systemError("dependency")
		case "40":
			return transfer.NativeReview{}, records.ErrConflict
		}
	}
	if errors.Is(err, migrations.ErrPublicationConflict) {
		err = records.ErrConflict
	}
	return review, err
}

// The original administrator can be absent from the incoming installation.
// Keep the import receipt only under the same surviving identity.
func systemReceipt(ctx context.Context, tx pgx.Tx, p access.Principal, totals transfer.Totals) error {
	id, ok := ctx.Value(transferKey{}).(string)
	if !ok {
		return nil
	}
	if _, err := tx.Exec(ctx, "INSERT INTO "+transferHistory+"(id,actor,kind) SELECT $1,id,'import' FROM "+accountUsers+" WHERE id=$2", id, p.SubjectID); err != nil {
		return err
	}
	return finishTransfer(ctx, tx, p, totals, "")
}

func systemReview(active, next *metadata.Catalog, local, incoming systemSnapshot, p access.Principal, in transfer.SystemImport) (transfer.NativeReview, error) {
	defs := next.Definitions()
	out := transfer.NativeReview{Revision: active.Digest(), Objects: sortedKeys(defs.Objects), Catalogs: sortedKeys(defs.OptionCatalogs),
		Conflicts: []transfer.Conflict{}, Dependencies: map[string][]string{}, External: map[string]string{}, Matches: map[string][]records.DuplicateMatch{}, Records: len(incoming.Tables[systemIdentityTable]),
		Losses: &transfer.Losses{Objects: []string{}, Fields: []string{}, Records: map[string][]string{}}}
	systemDifferences(active, next, local, incoming, &out)
	systemSettings(local, incoming, &out)

	h := sha256.New()
	if err := json.NewEncoder(h).Encode([]any{p.SubjectID, active.Digest(), in.Package.Archive, in.Choices, local}); err != nil {
		return out, err
	}
	out.Digest = fmt.Sprintf("%x", h.Sum(nil))
	return out, nil
}
