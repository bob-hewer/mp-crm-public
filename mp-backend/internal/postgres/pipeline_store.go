package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

const pipelineVisits = recordNamespace + ".pipeline_visits"

// Each active card has one open visit. A purge removes the history, including
// when a future create reuses the same UUID. A lost history store fails closed.
func reconcilePipelineStore(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='pipeline_visit_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+pipelineVisits+`(
 visit_id bigint GENERATED ALWAYS AS IDENTITY (MAXVALUE 9007199254740991 CACHE 1) PRIMARY KEY,
 record_id uuid NOT NULL REFERENCES `+lifecycle+`(id) ON DELETE CASCADE,
 object_key text NOT NULL, field_key text NOT NULL, stage text NOT NULL,
 entered_at timestamptz NOT NULL, exited_at timestamptz CHECK(exited_at>=entered_at));
 CREATE UNIQUE INDEX ON `+pipelineVisits+`(record_id) WHERE exited_at IS NULL;
 CREATE INDEX ON `+pipelineVisits+`(record_id,field_key,visit_id);
 ALTER TABLE `+accountRegistration+` ADD COLUMN pipeline_visit_store oid;
 UPDATE `+accountRegistration+` SET pipeline_visit_store='`+pipelineVisits+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN pipeline_visit_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(pipeline_visit_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, pipelineVisits).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("pipeline visit storage was lost or replaced")
	}
	return nil
}

// Activation cannot manufacture a business transition. Existing cards must
// already contain a valid option, including cards that can later be restored.
// Close visits for retired fields before admitting new configurations.
func checkPipelines(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, defs metadata.Definitions, roles map[string]bool, migrate bool) error {
	models, err := pipelines.Compile(c, defs)
	if err != nil {
		return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
	}
	fields := make([]string, 0, len(models))
	objects := sortedKeys(models)
	for _, object := range objects {
		m := models[object]
		fields = append(fields, m.Field)
		for _, e := range m.Transitions {
			for _, role := range e.Roles {
				roles[role] = true
			}
		}
	}
	if migrate {
		if _, err := tx.Exec(ctx, `UPDATE `+pipelineVisits+` v SET exited_at=greatest(v.entered_at,statement_timestamp())
 WHERE v.exited_at IS NULL AND NOT EXISTS(SELECT FROM unnest($1::text[],$2::text[]) active(object_key,field_key)
 WHERE active.object_key=v.object_key AND active.field_key=v.field_key)`, objects, fields); err != nil {
			return err
		}
	}
	for _, object := range objects {
		m := models[object]
		field := attr(m.Field)
		var invalid bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+objectTable(object)+" WHERE "+field+" IS NULL OR "+field+"<>ALL($1::text[]))", sortedKeys(m.Stages)).Scan(&invalid); err != nil {
			return err
		}
		if invalid {
			return fmt.Errorf("%w: %s.%s has records outside the stage graph", metadata.ErrInvalidChange, object, m.Field)
		}
		if err := checkPipelineCapacity(ctx, tx, object, m); err != nil {
			if errors.Is(err, pipelines.ErrWIP) {
				return fmt.Errorf("%w: %s exceeds pipeline capacity", metadata.ErrInvalidChange, object)
			}
			return err
		}
		if !migrate {
			continue
		}
		if _, err := tx.Exec(ctx, `INSERT INTO `+pipelineVisits+`(object_key,field_key,record_id,stage,entered_at)
 SELECT $1,$2,o.id,o.`+field+`,statement_timestamp() FROM `+objectTable(object)+` o JOIN `+lifecycle+` l USING(id)
 WHERE l.deleted_at IS NULL AND NOT EXISTS (SELECT FROM `+pipelineVisits+` v WHERE v.record_id=o.id AND v.exited_at IS NULL)`, object, m.Field); err != nil {
			return err
		}
	}
	return nil
}

// Capacity is a global invariant, including records the caller cannot see.
// Both the write and the predicate read run in the same SERIALIZABLE snapshot.
// Competing writers of the last slot conflict and retry the whole command.
// The caller learns only that the graph cannot be admitted.
func checkPipelineCapacity(ctx context.Context, tx pgx.Tx, object string, m *pipelines.Model) error {
	stage := "o." + attr(m.Field)
	assignee := "NULL::uuid"
	if m.Assignee != "" {
		assignee = "o." + attr(m.Assignee+"Id")
	}
	var args []any
	var checks []string
	var active []string
	var limits []string
	for _, key := range sortedKeys(m.Stages) {
		s := m.Stages[key]
		if !s.Final() {
			active = append(active, key)
		}
		if s.WIP != 0 || s.PerAssignee != 0 {
			limits = append(limits, "("+addArg(&args, key)+"::text,"+addArg(&args, s.WIP)+"::int,"+addArg(&args, s.PerAssignee)+"::int)")
		}
	}
	if len(limits) > 0 {
		checks = append(checks, `SELECT FROM cards c JOIN (VALUES `+strings.Join(limits, ",")+`) b(stage,total,individual) USING(stage)
 GROUP BY b.stage,b.total,b.individual,GROUPING SETS ((),(c.assignee))
 HAVING GROUPING(c.assignee)=1 AND b.total>0 AND count(*)>b.total
 OR GROUPING(c.assignee)=0 AND c.assignee IS NOT NULL AND b.individual>0 AND count(*)>b.individual`)
	}
	if m.WIP != 0 || m.PerAssignee != 0 {
		checks = append(checks, `SELECT FROM cards WHERE stage=ANY(`+addArg(&args, active)+`::text[])
 GROUP BY GROUPING SETS ((),(assignee))
 HAVING GROUPING(assignee)=1 AND count(*)>NULLIF(`+addArg(&args, m.WIP)+`::int,0)
 OR GROUPING(assignee)=0 AND assignee IS NOT NULL AND count(*)>NULLIF(`+addArg(&args, m.PerAssignee)+`::int,0)`)
	}
	if len(checks) == 0 {
		return nil
	}
	var full bool
	stmt := "WITH cards AS (SELECT " + stage + " AS stage," + assignee + " AS assignee FROM " + objectTable(object) + " o JOIN " + lifecycle + " l USING(id) WHERE l.deleted_at IS NULL) SELECT EXISTS(" + strings.Join(checks, " UNION ALL ") + ")"
	if err := tx.QueryRow(ctx, stmt, args...).Scan(&full); err != nil {
		return err
	}
	if full {
		return pipelines.ErrWIP
	}
	return nil
}

func (t *recordTx) leaveStages(ids []string) error {
	tag, err := t.Exec(t.ctx, "UPDATE "+pipelineVisits+" SET exited_at=greatest(entered_at,$1) WHERE record_id=ANY($2::text[]::uuid[]) AND exited_at IS NULL", t.evaluationTime, ids)
	if err == nil && tag.RowsAffected() != int64(len(ids)) {
		return records.ErrUnavailable
	}
	return err
}

func (t *recordTx) enterStages(object string, ids []string) error {
	m := t.pipelines[object]
	tag, err := t.Exec(t.ctx, `INSERT INTO `+pipelineVisits+`(object_key,field_key,record_id,stage,entered_at)
 SELECT $1,$2,id,`+attr(m.Field)+`,$3 FROM `+objectTable(object)+` WHERE id=ANY($4::text[]::uuid[])`, object, m.Field, t.evaluationTime, ids)
	if err == nil && tag.RowsAffected() != int64(len(ids)) {
		return records.ErrUnavailable
	}
	return err
}

func (t *recordTx) pipelineLifecycle(object string, ids []string, restoring bool) error {
	m := t.pipelines[object]
	if m == nil {
		return nil
	}
	if !restoring {
		return t.leaveStages(ids)
	}
	if err := checkPipelineCapacity(t.ctx, t.Tx, object, m); err != nil {
		return err
	}
	return t.enterStages(object, ids)
}

func (t *recordTx) stageHistory(ref records.Ref, before int64, state *pipelines.State) error {
	view, err := t.historyView(ref)
	if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if !view.allowed(state.Field, state.Field) || !view.allowed(state.Field, "") {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT visit_id,stage,entered_at,exited_at FROM `+pipelineVisits+`
 WHERE record_id=$1 AND field_key=$2 AND ($3::bigint=0 OR visit_id<$3)
 ORDER BY visit_id DESC LIMIT $4`, ref.ID, state.Field, before, records.DefaultPageSize+1)
	if err != nil {
		return err
	}
	defer rows.Close()
	var cursor int64
	for rows.Next() {
		if len(state.History) == records.DefaultPageSize {
			state.NextBefore = cursor
			break
		}
		var v pipelines.Visit
		if err := rows.Scan(&cursor, &v.Stage, &v.EnteredAt, &v.ExitedAt); err != nil {
			return err
		}
		end := t.evaluationTime
		if v.ExitedAt != nil {
			end = v.ExitedAt.UTC()
			v.ExitedAt = &end
		}
		v.EnteredAt = v.EnteredAt.UTC()
		v.DurationSeconds = max(0, int64(end.Sub(v.EnteredAt)/time.Second))
		state.History = append(state.History, v)
	}
	return rows.Err()
}
