package postgres

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

// Use the same row/field pairing as GET /pipeline. A read grant on the
// current status alone is not authorization to see when it changed.
func (t *recordTx) pipelineScope(object string, plan *selection, keys ...string) error {
	if err := t.allow(object, "read_feed"); err != nil {
		return err
	}
	d := t.decisions[object]
	for _, key := range keys {
		if key != "" && (!records.ReadableField(t.cat, t.actor, object, key) || !t.cat.AttributeUse(object, key).Visible) {
			return records.ErrForbidden
		}
	}
	var permitted []string
	for _, mask := range []metadata.RowScopes{metadata.ScopeAll, metadata.ScopeAll | metadata.ScopeOwn, metadata.ScopeAll | metadata.ScopeGroup, metadata.AnyScope} {
		view := historyView{decision: d, mask: mask}
		ok := view.allowed("", "")
		for _, key := range keys {
			if key != "" {
				ok = ok && view.allowed(key, "") && view.allowed(key, key)
			}
		}
		if ok {
			permitted = append(permitted, fmt.Sprint(mask))
		}
	}
	if len(permitted) == 0 {
		return records.ErrForbidden
	}
	scope := t.scopeMask(object, d, d.RequiredScopes("read")|d.RequiredScopes("read_feed"), &plan.args, plan)
	plan.from += " AND " + scope + " IN (" + strings.Join(permitted, ",") + ")"
	return nil
}

// Aggregate the full authorized population in one snapshot. Duration uses
// the whole interval of a qualifying visit. Bounds select by entry time and
// must not clip duration or discard the exit of a visit begun in the period.
func (t *recordTx) pipelineGroups(d presentation.Dataset, plan selection, out *presentation.DatasetPage) error {
	spec := d.PipelineMetric
	root := t.pipelines[d.Object]
	if root == nil || root.Field != spec.Field {
		return records.ErrInvalid
	}
	m := root.Select(spec.Pipeline)
	if m == nil || spec.Stage != "" && m.Stages[spec.Stage].Kind == "" {
		return records.ErrInvalid
	}
	if err := t.pipelineScope(d.Object, &plan, m.Field, m.Selector); err != nil {
		return err
	}
	arg := func(x any) string { return addArg(&plan.args, x) }
	key := arg(root.VisitKey(m.Key))
	if root.Selector != "" {
		plan.from += " AND " + visitKeySQL(root, &plan.args) + "=" + key
	}
	snapshot := arg(t.evaluationTime) + "::timestamptz"
	bound := func(s string) string {
		if s == "" {
			return "NULL::timestamptz"
		}
		at, _ := time.Parse(time.RFC3339Nano, s) // Validated by Dataset.Validate.
		return arg(at) + "::timestamptz"
	}
	from, to := bound(spec.From), bound(spec.To)
	filter := "(" + from + " IS NULL OR entered_at>=" + from + ") AND (" + to + " IS NULL OR entered_at<" + to + ")"
	if spec.Stage != "" {
		filter += " AND stage=" + arg(spec.Stage)
	}
	stage, grouping := "NULL::text", ""
	if d.Kind == "chart" {
		stage, grouping = "stage", " GROUP BY stage"
	}
	measure := "count(*) FILTER(WHERE origin='transition')"
	if spec.Operation != "transition_count" {
		reduce := "sum"
		if spec.Operation == "stage_duration_avg" {
			reduce = "avg"
		}
		measure = reduce + "(greatest(0,extract(epoch from coalesce(exited_at," + snapshot + ")-entered_at))) FILTER(WHERE origin NOT IN ('activation','unknown'))"
	}
	// The separate coverage row survives even when no stage is in the
	// requested interval. An activation is a baseline of unknown age.
	stmt := `WITH eligible AS MATERIALIZED (SELECT o.id` + plan.tables + plan.from + `),
 visits AS MATERIALIZED (
 SELECT v.record_id, v.stage, v.entered_at, v.exited_at, v.origin FROM ` + pipelineVisits + ` v
 JOIN eligible e ON e.id=v.record_id WHERE v.field_key=` + arg(m.Field) + ` AND v.pipeline_key=` + key + ` AND v.entered_at<=` + snapshot + `),
 coverage AS (
 SELECT count(*)>0 AS available,
 count(DISTINCT record_id)=(SELECT count(*) FROM eligible) AND
 NOT coalesce(bool_or(origin IN ('activation','unknown') AND (` + from + ` IS NULL OR entered_at>=` + from + `)),false) AS complete
 FROM visits),
 reduced AS (
 SELECT ` + stage + ` AS stage, count(*) AS visits, count(*) FILTER(WHERE origin IN ('activation','unknown')) AS missing,
 (` + measure + `)::text AS value FROM visits WHERE ` + filter + grouping + `)
 SELECT available, complete, stage, visits, missing, value FROM coverage LEFT JOIN reduced ON TRUE`
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	var available, complete bool
	out.HistoryAvailable, out.HistoryComplete = &available, &complete
	out.Groups = []presentation.Group{}
	byStage := map[string]presentation.Group{}
	for rows.Next() {
		var stage, raw *string
		var visits, missing *int64
		if err := rows.Scan(&available, &complete, &stage, &visits, &missing, &raw); err != nil {
			return err
		}
		if visits == nil {
			continue
		}
		var value any
		if raw != nil && available && (*visits > 0 || complete) {
			if spec.Operation == "transition_count" {
				if *raw != "0" || *missing == 0 {
					var valid bool
					value, valid = records.QueryScalar("integer", json.Number(*raw))
					if !valid {
						return records.ErrQueryTooLarge
					}
				}
			} else {
				value = *raw
			}
		}
		row := presentation.Group{Keys: []any{}, Values: []any{value}}
		if stage == nil {
			out.Groups = append(out.Groups, row)
		} else {
			row.Keys = []any{*stage}
			byStage[*stage] = row
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if d.Kind == "chart" {
		for _, stage := range m.StageOrder {
			if g, ok := byStage[stage]; ok {
				out.Groups = append(out.Groups, g)
				delete(byStage, stage)
			}
		}
		// Closed visits of a removed stage remain part of the total.
		for _, stage := range sortedKeys(byStage) {
			out.Groups = append(out.Groups, byStage[stage])
		}
		if len(out.Groups) > records.MaxRequestRecords {
			return records.ErrQueryTooLarge
		}
	}
	return nil
}
