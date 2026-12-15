package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/migrations"
)

type schemaCheckpoint struct {
	Field    int    `json:"field"`
	After    string `json:"after,omitempty"`
	Index    int    `json:"index"`
	Head     int64  `json:"head"`
	Restarts int    `json:"restarts"`
}

func (cp schemaCheckpoint) valid(plan schemaPlan) bool {
	return cp.Field >= 0 && cp.Field <= len(plan.fields) && cp.Index >= 0 && cp.Index <= len(plan.indexes) &&
		cp.Restarts >= 0 && cp.Restarts <= maxSchemaRestarts && cp.Head >= 0 &&
		(cp.After == "" || cp.Field < len(plan.fields) && records.ValidID(cp.After))
}

var errInputsChanged = errors.New("schema plan inputs changed")

type schemaActivation struct {
	job    jobs.Job
	stage  *schema.Stage
	inputs []string
	head   int64
}

// The publication lock conflicts with all record transactions. The journal
// head observed here therefore covers every change preceding activation.
func (a schemaActivation) check(ctx context.Context, tx pgx.Tx) error {
	if err := reserveJobFinish(ctx, tx, a.job); err != nil {
		return err
	}
	return checkSchemaInputs(ctx, tx, a.inputs, a.head)
}

func checkSchemaInputs(ctx context.Context, tx pgx.Tx, inputs []string, head int64) error {
	if len(inputs) == 0 {
		return nil
	}
	var changed bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+recordChanges+" WHERE event_id>$1 AND object_key=ANY($2::text[]))", head, inputs).Scan(&changed); err != nil {
		return err
	}
	if changed {
		return errInputsChanged
	}
	return nil
}

func (a schemaActivation) finish(ctx context.Context, tx pgx.Tx) error {
	return finishReservedJobTx(ctx, tx, a.job, jobs.Step{Done: true})
}

func discardSchemaPlan(ctx context.Context, tx pgx.Tx, id string, failed bool) error {
	if failed {
		if err := migrations.Discard(ctx, tx, id); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET payload='{}'::json,payload_digest=NULL WHERE id=$1 AND kind=$2 AND state IN ('succeeded','failed','canceled')", id, publication.SchemaPlanKind)
	return err
}

func (s *Service) ApplySchemaStep(ctx context.Context, j jobs.Job, active, next *metadata.Catalog, activate publication.Activation) (jobs.Step, error) {
	plan, err := compileSchemaPlan(ctx, active, next)
	if err != nil {
		return jobs.Step{}, errors.Join(jobs.ErrPermanent, err)
	}
	plan.stage.JobID = j.ID
	step, err := s.applySchemaPlan(ctx, j, active, next, plan, activate)
	var cause *pgconn.PgError
	if err != nil && (errors.Is(err, migrations.ErrPublicationConflict) || errors.Is(err, migrations.ErrInvalidModel) || calculationIssueCode(err) != "" ||
		errors.As(err, &cause) && (cause.Code == "54000" || cause.Code == "54011" || cause.Code == "57014" && ctx.Err() == nil)) {
		return jobs.Step{}, errors.Join(jobs.ErrPermanent, err)
	}
	return step, err
}

func (s *Service) applySchemaPlan(ctx context.Context, j jobs.Job, active, next *metadata.Catalog, plan schemaPlan, activate publication.Activation) (jobs.Step, error) {
	var cp schemaCheckpoint
	initial := len(j.Checkpoint) == 0
	if !initial && (json.Unmarshal(j.Checkpoint, &cp) != nil || !cp.valid(plan)) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	actor := access.Principal{SubjectID: j.SubjectID}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	if !initial && cp.Field == len(plan.fields) && cp.Index == len(plan.indexes) {
		final := schemaActivation{job: j, stage: plan.prepared(cp.Index), head: cp.Head, inputs: plan.inputs}
		err := activate(func(candidate *metadata.Catalog, expected string) error {
			if candidate.Digest() != next.Digest() || expected != active.Digest() {
				return metadata.ErrRevisionConflict
			}
			return s.publishObjects(ctx, candidate, expected, actor, catalogOperation{prepared: &final})
		})
		if !errors.Is(err, errInputsChanged) {
			if err != nil {
				return jobs.Step{}, err
			}
			return jobs.Step{Done: true, Committed: true}, nil
		}
		// The failed save restored the previous source journal. Record a fresh
		// starting point in a new transaction, keeping any complete indexes.
	}
	var step jobs.Step
	err := pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
		if err := reserveJobFinish(ctx, tx, j); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "SET LOCAL statement_timeout='30s'; SET LOCAL lock_timeout='5s'"); err != nil {
			return err
		}
		switch {
		case initial:
			if err := migrations.Prepare(ctx, tx, active.Digest(), nil, plan.prepared(0)); err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, changeHeadSQL).Scan(&cp.Head); err != nil {
				return err
			}
		case cp.Field == len(plan.fields) && cp.Index < len(plan.indexes):
			if err := migrations.Prepare(ctx, tx, active.Digest(), plan.prepared(cp.Index), plan.prepared(cp.Index+1)); err != nil {
				return err
			}
			cp.Index++
		default:
			digest, err := migrations.RecordPublication(ctx, tx)
			if err != nil {
				return err
			}
			if digest != active.Digest() {
				return metadata.ErrRevisionConflict
			}
			var current bool
			if err := tx.QueryRow(ctx, "SELECT coalesce(model->'stage'=$1::jsonb,false) FROM mpcrm_data.publication_state WHERE singleton", plan.prepared(cp.Index)).Scan(&current); err != nil {
				return err
			}
			if !current {
				return migrations.ErrPublicationConflict
			}
		}
		if err := requirePublishedSettings(ctx, tx, active, actor, "metadata", "update", records.ErrForbidden); err != nil {
			return err
		}
		if err := requireProtectionEditor(ctx, tx, actor, active, next); err != nil {
			return err
		}
		if !initial && len(plan.fields) > 0 {
			if err := checkSchemaInputs(ctx, tx, plan.inputs, cp.Head); errors.Is(err, errInputsChanged) {
				if cp.Restarts >= maxSchemaRestarts {
					return errors.Join(jobs.ErrPermanent, err)
				}
				cp.Restarts++
				cp.Field, cp.After = 0, ""
				if err := tx.QueryRow(ctx, changeHeadSQL).Scan(&cp.Head); err != nil {
					return err
				}
			} else if err != nil {
				return err
			}
			if cp.Field < len(plan.fields) {
				count, err := cp.fill(ctx, tx, plan.fields[cp.Field], active, next)
				if err != nil {
					return err
				}
				step.Processed = int64(count)
			}
		}
		var err error
		step.Checkpoint, err = json.Marshal(cp)
		if err != nil {
			return err
		}
		return finishReservedJobTx(ctx, tx, j, step)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}

func (cp *schemaCheckpoint) fill(ctx context.Context, tx pgx.Tx, step calculationStep, active, next *metadata.Catalog) (int, error) {
	table := objectTable(step.object)
	query := "SELECT o.id::text FROM " + table + " o"
	args := []any{schemaPageSize + 1}
	if cp.After != "" {
		query += " WHERE o.id>$2::uuid"
		args = append(args, cp.After)
	}
	rows, err := tx.Query(ctx, query+" ORDER BY o.id ASC LIMIT $1", args...)
	if err != nil {
		return 0, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, err
	}
	if len(ids) > schemaPageSize {
		ids = ids[:schemaPageSize]
		cp.After = ids[len(ids)-1]
	} else {
		cp.Field++
		cp.After = ""
	}
	if len(ids) == 0 {
		return 0, nil
	}
	if _, err := step.apply(ctx, tx, next, ids, nil); err != nil {
		return 0, err
	}
	// A synchronous rebuild only touches active rows. Preserve the last
	// accepted value on trashed records, even after restarting a dirty pass.
	pending := pendingColumn(schema.AttributeColumn(step.field))
	value := "NULL"
	if previous, ok := active.Computation(step.object, step.field); ok && previous.Stored {
		value = "o." + attr(step.field)
	}
	set := pending + "=" + value
	if step.mode != "sync" {
		set += "," + pendingColumn(schema.SnapshotColumn(step.field)) + "=NULL"
	}
	_, err = tx.Exec(ctx, "UPDATE "+table+" o SET "+set+" FROM "+lifecycle+" l WHERE l.id=o.id AND l.deleted_at IS NOT NULL AND o.id=ANY($1::text[]::uuid[])", ids)
	return len(ids), err
}
