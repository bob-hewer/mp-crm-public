package migrations

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
)

// Prepare adds private calculation columns or builds the next lookup index.
// The caller owns the job lease and commits its checkpoint in this transaction.
func Prepare(ctx context.Context, tx pgx.Tx, expected string, prior, next *schema.Stage) error {
	if err := lockPublication(ctx, tx); err != nil {
		return err
	}
	b, err := loadBaseline(ctx, tx, true)
	if err != nil {
		return err
	}
	if !b.exists || expected == "" || b.digest != expected || !reflect.DeepEqual(b.model.Stage, prior) || next == nil || next.Target == expected {
		return ErrPublicationConflict
	}
	if prior != nil {
		if len(next.Indexes) != len(prior.Indexes)+1 {
			return ErrInvalidModel
		}
		earlier := *next
		earlier.Indexes = next.Indexes[:len(prior.Indexes)]
		if len(earlier.Indexes) == 0 {
			earlier.Indexes = nil
		}
		if !reflect.DeepEqual(*prior, earlier) {
			return ErrInvalidModel
		}
	} else if len(next.Indexes) != 0 {
		return ErrInvalidModel
	}
	from, err := b.model.Expanded()
	if err != nil {
		return err
	}
	b.model.Stage = next
	to, err := b.model.Expanded()
	if err != nil {
		return err
	}
	steps, err := plan(from, to)
	if err != nil {
		return err
	}
	for _, step := range steps {
		if _, err := tx.Exec(ctx, step.sql); err != nil {
			return err
		}
	}
	return recordStage(ctx, tx, b.model)
}

func recordStage(ctx context.Context, tx pgx.Tx, model schema.Model) error {
	expanded, err := model.Expanded()
	if err != nil {
		return err
	}
	fingerprint, err := verifyCatalog(ctx, tx, expanded)
	if err != nil {
		return err
	}
	data, err := json.Marshal(model)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE mpcrm_data.publication_state SET model=$1,catalog_fingerprint=$2 WHERE singleton", data, fingerprint)
	return err
}

// Only the registered owner can discard its own preparation. Another
// publication may already have removed the storage and accepted a new digest.
func Discard(ctx context.Context, tx pgx.Tx, jobID string) error {
	if err := lockPublication(ctx, tx); err != nil {
		return err
	}
	b, err := loadBaseline(ctx, tx, true)
	if err != nil {
		return err
	}
	if b.model.Stage == nil || b.model.Stage.JobID != jobID {
		return nil
	}
	if err := removeStage(ctx, tx, b.model.Stage); err != nil {
		return err
	}
	b.model.Stage = nil
	return recordStage(ctx, tx, b.model)
}

func removeStage(ctx context.Context, tx pgx.Tx, stage *schema.Stage) error {
	for _, index := range stage.Indexes {
		kind := "lookup"
		if index.Folded {
			kind = "folded"
		}
		if _, err := tx.Exec(ctx, "DROP INDEX "+qualified(schema.IndexName(index.Table, kind, index.Columns...))); err != nil {
			return err
		}
	}
	for _, col := range stage.Columns {
		if _, err := tx.Exec(ctx, "ALTER TABLE "+qualified(col.Table)+" DROP COLUMN "+quoted(schema.StageName(col.Name))); err != nil {
			return err
		}
	}
	return nil
}

// An ordinary save may win the publication race. A same-revision startup
// must instead preserve the partially completed plan for its next claimant.
func (e Executor) settleStage(ctx context.Context, tx pgx.Tx, previous *baseline, next schema.Model, digest string) error {
	active := previous.model.Stage
	if e.Prepared == nil {
		if active != nil && (previous.digest != digest || next.Version != previous.model.Version) {
			if err := removeStage(ctx, tx, active); err != nil {
				return err
			}
		}
		previous.model.Stage = nil
		return nil
	}
	if active == nil || active.Target != digest || !reflect.DeepEqual(active, e.Prepared) || e.BeforeActivation == nil {
		return ErrPublicationConflict
	}
	if err := e.BeforeActivation(ctx, tx); err != nil {
		return err
	}
	expanded, err := previous.model.Expanded()
	if err != nil {
		return err
	}
	for _, col := range active.Columns {
		if next.Tables[col.Table][col.Name] != col.Type {
			return errors.New("prepared column does not match candidate")
		}
		alter := "ALTER TABLE " + qualified(col.Table)
		if current := expanded.Tables[col.Table][col.Name]; current != "" {
			// A synchronized result of unchanged type is fully reproducible.
			// Retypes and existing captured values never use this path.
			if current != col.Type || previous.model.RequiredColumns(col.Table)[col.Name] || previous.model.References[col.Table][col.Name] != "" {
				return ErrInvalidModel
			}
			if _, err := tx.Exec(ctx, alter+" DROP COLUMN "+quoted(col.Name)); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, alter+" RENAME COLUMN "+quoted(schema.StageName(col.Name))+" TO "+quoted(col.Name)); err != nil {
			return err
		}
		delete(expanded.Tables[col.Table], schema.StageName(col.Name))
		expanded.Tables[col.Table][col.Name] = col.Type
	}
	previous.model = expanded
	return nil
}
