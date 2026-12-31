package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

type calculationKey struct{ object, field string }

func needsRangeCheck(calc metadata.Computation) bool {
	return calc.Program.Result == "decimal" && calc.Program.Root.Op != "field" && calc.Program.Root.Op != "number"
}

// Even a boolean comparison or a template can fail after an input change.
// Mark the whole program so SQL evaluates only the selected branch of IF.
func containsCheckedArithmetic(node *formula.Instruction) bool {
	return node.Op == "/" || node.Op == "*" || node.Name == "POWER" || slices.ContainsFunc(node.Args, containsCheckedArithmetic)
}

func needsValidation(calc metadata.Computation) bool {
	return needsRangeCheck(calc) || containsCheckedArithmetic(calc.Program.Root)
}

type calculationInput struct {
	calculationKey
	attribute string
	// Retrace this prefix to reach the result's row from a modified input.
	hops []metadata.RelationBinding
}
type calculationStep struct {
	calculationKey
	mode, kind string
	stored     bool
	validate   bool
	columns    []string // Populated only for formulas on declared attributes.
	inputs     []calculationInput
	staging    map[calculationKey]bool
}

// Bind dependencies once per catalog. Every link in a path is itself an
// input, including a collection whose last active member can disappear.
func calculationPlan(c *metadata.Catalog) []calculationStep {
	var steps []calculationStep
	seen := map[calculationKey]bool{}
	var visit func(calculationKey)
	visit = func(key calculationKey) {
		if seen[key] {
			return
		}
		seen[key] = true
		calc, ok := c.Computation(key.object, key.field)
		if !ok {
			return
		}
		step := calculationStep{calculationKey: key, mode: calc.Mode, kind: calc.Program.Result, stored: calc.Stored}
		step.validate = needsValidation(calc)
		if calc.SettingKind == metadata.FieldFormula {
			_, ft, _ := c.RecordField(key.object, key.field)
			for _, a := range ft.Attributes {
				step.columns = append(step.columns, key.field+a.Suffix)
			}
		}
		paths, err := calc.InputPaths(c, key.object)
		if err != nil {
			panic("unbound catalog calculation: " + key.object + "." + key.field)
		}
		for _, path := range paths {
			var hops []metadata.RelationBinding
			addLink := func(object string, a metadata.Attribute) {
				step.inputs = append(step.inputs, calculationInput{calculationKey{object, a.Field}, a.Field, slices.Clone(hops)})
				hop, _ := c.RelationBinding(object, a.Field)
				hops = append(hops, hop)
			}
			for part := &path; part != nil; part = part.Projection {
				for _, h := range part.Steps {
					addLink(h.Object, h.Link)
				}
				a := part.Attribute
				if a.Storage == "reference" {
					addLink(part.Object, a)
					continue
				}
				source := calculationKey{part.Object, a.Field}
				if c.HasComputation(source.object, source.field) {
					visit(source)
				}
				// Captures observe link identities, never a later change to the value.
				// The visit above still orders initial copies after stored inputs.
				if calc.Mode == "sync" {
					column := a.Key
					if _, ft, _ := c.RecordField(part.Object, a.Field); ft.Collection {
						// A role of a JSON collection shares its field's column.
						column = a.Field
					}
					step.inputs = append(step.inputs, calculationInput{source, column, hops})
				}
			}
		}
		steps = append(steps, step)
	}
	for _, object := range slices.Sorted(c.RecordObjects()) {
		fields, _ := c.RecordFields(object)
		for _, field := range fields {
			calc, ok := c.Computation(object, field)
			if !ok || (!calc.Stored && !needsValidation(calc)) {
				continue
			}
			visit(calculationKey{object, field})
		}
	}
	return steps
}

// Publication compares executable programs and bound paths under the lock.
// Labels, ACLs and unrelated settings do not affect stored results.
func rebuildComputations(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, steps []calculationStep) error {
	for _, s := range steps {
		if _, err := s.apply(ctx, tx, c, nil, nil); err != nil {
			if code := calculationIssueCode(err); code != "" {
				return c.CalculationIssue(s.object, s.field, code, metadata.ErrInvalidChange)
			}
			return err
		}
	}
	return nil
}

func changedComputations(c, prior *metadata.Catalog) []calculationStep {
	var out []calculationStep
	steps := calculationPlan(c)
	if len(steps) == 0 {
		return nil
	}
	previous := map[calculationKey]calculationStep{}
	if prior != nil {
		for _, s := range calculationPlan(prior) {
			previous[s.calculationKey] = s
		}
	}
	affected := map[calculationKey]bool{}
	for _, s := range steps {
		old, ok := previous[s.calculationKey]
		changed := !ok || !reflect.DeepEqual(old, s)
		if !changed {
			before, _ := prior.Computation(s.object, s.field)
			after, _ := c.Computation(s.object, s.field)
			changed = !reflect.DeepEqual(before.Program, after.Program) || !reflect.DeepEqual(before.Filter, after.Filter)
		}
		if !changed {
			changed = slices.ContainsFunc(s.inputs, func(input calculationInput) bool { return affected[input.calculationKey] })
		}
		if !changed {
			continue
		}
		affected[s.calculationKey] = true
		if s.stored {
			out = append(out, s)
		}
	}
	return out
}

func calculationIssueCode(err error) string {
	switch {
	case errors.Is(err, errFormulaResult):
		return "calculation_failed"
	case isCalculationOverflow(err):
		return "calculation_overflow"
	case isDivisionByZero(err):
		return "calculation_division_by_zero"
	default:
		return ""
	}
}

// Use the in-memory catalog only when it matches the locked publication. A
// cold publisher can reconstruct the plan from the accepted definition. If an
// older definition no longer compiles, rebuild rather than skip any results.
func (s *Service) previousCalculations(ctx context.Context, tx pgx.Tx, digest string) (*metadata.Catalog, error) {
	if active := s.recordModel.Load(); active != nil && active.cat.Digest() == digest {
		return active.cat, nil
	}
	var raw []byte
	if err := tx.QueryRow(ctx, "SELECT definition::text FROM mpcrm_data.publication_state WHERE singleton").Scan(&raw); err != nil {
		return nil, err
	}
	var defs metadata.Definitions
	if err := json.Unmarshal(raw, &defs); err != nil {
		return nil, nil
	}
	previous, _ := metadata.Compile(defs)
	return previous, nil
}

// An empty key marks insertions and lifecycle changes that affect the whole
// record. A stored output propagates only when SQL changed its value.
type dirtyInputs map[calculationKey]map[string]bool

func (d dirtyInputs) add(r records.Ref, attribute string) {
	k := calculationKey{r.Object, attribute}
	if d[k] == nil {
		d[k] = map[string]bool{}
	}
	d[k][r.ID] = true
}

func (g *recordGraph) refreshComputations(touched map[endpoint]bool) error {
	if len(g.t.calculations) == 0 {
		return nil
	}
	dirty := dirtyInputs{}
	for ref := range g.changed {
		if g.isNew(ref) {
			dirty.add(ref, "")
			continue
		}
		dirty.add(ref, "updatedAt")
		dirty.add(ref, "updatedBy")
		if node := g.nodes[ref.ID]; node != nil {
			for col := range node.data.Columns {
				dirty.add(ref, col)
			}
		}
	}
	for ep := range touched {
		dirty.add(ep.anchor, ep.field)
	}
	return g.t.refreshDirty(g.changed, dirty, g)
}

// Bulk inserts and lifecycle transitions affect complete rows.
func (t *recordTx) refreshComputations(changed map[records.Ref]bool) error {
	if len(t.calculations) == 0 {
		return nil
	}
	dirty := dirtyInputs{}
	for ref := range changed {
		dirty.add(ref, "")
	}
	return t.refreshDirty(changed, dirty, nil)
}

func (t *recordTx) refreshDirty(changed map[records.Ref]bool, dirty dirtyInputs, graph *recordGraph) error {
	derived := map[string]bool{}
	for _, step := range t.calculations {
		candidates := map[string]bool{}
		maps.Copy(candidates, dirty[calculationKey{step.object, ""}])
		for _, input := range step.inputs {
			selected := dirty[calculationKey{input.object, input.attribute}]
			whole := dirty[calculationKey{input.object, ""}]
			if len(input.hops) == 0 {
				maps.Copy(candidates, selected)
				continue
			}
			if len(selected)+len(whole) == 0 {
				continue
			}
			suffix := map[string]bool{}
			maps.Copy(suffix, whole)
			maps.Copy(suffix, selected)
			for i := len(input.hops) - 1; i >= 0 && len(suffix) > 0; i-- {
				hop := input.hops[i]
				hop.Reversed = !hop.Reversed
				parents, err := t.membersByAnchor(sortedKeys(suffix), hop)
				if err != nil {
					return err
				}
				clear(suffix)
				for _, refs := range parents {
					for _, r := range refs {
						suffix[r.ID] = true
					}
				}
			}
			maps.Copy(candidates, suffix)
		}
		if len(candidates) == 0 {
			continue
		}
		ids := sortedKeys(candidates)
		if step.stored || step.validate {
			next, err := step.apply(t.ctx, t.Tx, t.cat, ids, func(id, key string, old json.RawMessage) {
				change := t.trackChange(records.Ref{Object: step.object, ID: id})
				if _, known := change.Before.Columns[key]; !known && change.Action != "create" {
					change.Before.Columns[key] = old
				}
				change.After.Columns[key] = nil
			})
			if err != nil {
				if calculationIssueCode(err) != "" {
					return t.calculationError(step, ids, graph, err)
				}
				return err
			}
			if step.stored {
				ids = next
			}
		}
		for _, id := range ids {
			r := records.Ref{Object: step.object, ID: id}
			if len(step.columns) == 0 {
				dirty.add(r, step.field)
			}
			for _, key := range step.columns {
				dirty.add(r, key)
			}
			if step.stored && !changed[r] {
				derived[id] = true
			}
		}
	}
	if len(derived) > 0 {
		_, err := t.Exec(t.ctx, "INSERT INTO "+lifecycle+"(id,version) SELECT unnest($1::text[])::uuid,2 ON CONFLICT(id) DO UPDATE SET version="+lifecycle+".version+1", sortedKeys(derived))
		return err
	}
	return nil
}

type resultOverflow struct{ id string }

func (e resultOverflow) Error() string { return "calculation exceeds the result domain" }
func isCalculationOverflow(err error) bool {
	var overflow resultOverflow
	var postgres *pgconn.PgError
	return errors.As(err, &overflow) || errors.As(err, &postgres) && postgres.Code == "22003"
}

func (t *recordTx) calculationError(s calculationStep, ids []string, g *recordGraph, err error) error {
	var failure resultOverflow
	identified := errors.As(err, &failure)
	if !identified {
		// A native PostgreSQL arithmetic error aborts the transaction before a row
		// can be identified. Expose only an already-authorized unambiguous row.
		if len(ids) != 1 || !t.decisions[s.object].PermitsValue("read", metadata.ScopeAll, s.field, s.field) {
			return records.ErrInvalid
		}
		failure.id = ids[0]
	}
	ref := records.Ref{Object: s.object, ID: failure.id}
	if g == nil || g.nodes[ref.ID] == nil || !records.ReadableField(t.cat, t.actor, s.object, s.field) || !t.cat.AttributeUse(s.object, s.field).Visible {
		return records.ErrInvalid
	}
	mask := metadata.ScopeAll
	if identified {
		scopes, e := t.readableTrackedRows(s.object, []string{failure.id})
		if e != nil {
			return e
		}
		mask = scopes[failure.id]
		if !t.decisions[s.object].PermitsValue("read", mask, s.field, s.field) {
			return records.ErrInvalid
		}
	}
	issue := &records.FieldError{Object: s.object, ID: ref.ID, Field: s.field, Code: calculationIssueCode(err)}
	node := g.nodes[ref.ID]
	issue.CausedBy = t.calculationCauses(ref, s.field, mask, node.create, slices.Collect(maps.Keys(node.data.Values)))
	return issue
}

func (t *recordTx) calculationCauses(ref records.Ref, field string, mask metadata.RowScopes, create bool, inputs []string) []records.IssueCause {
	seen := map[string]bool{}
	matched := map[string]bool{}
	var walk func(string)
	walk = func(key string) {
		if seen[key] {
			return
		}
		seen[key] = true
		calc, ok := t.cat.Computation(ref.Object, key)
		if !ok {
			return
		}
		for _, dep := range calc.Program.Dependencies {
			path, err := t.cat.CalculationPath(ref.Object, dep)
			if err != nil {
				continue
			}
			a := path.Attribute
			if len(path.Steps) > 0 {
				a = path.Steps[0].Link
			}
			if t.cat.HasComputation(ref.Object, a.Field) {
				walk(a.Field)
				continue
			}
			if slices.Contains(inputs, a.Field) && records.ReadableField(t.cat, t.actor, ref.Object, a.Field) && t.cat.AttributeUse(ref.Object, a.Key).Visible &&
				t.decisions[ref.Object].PermitsValue("read", mask, a.Field, a.Key) {
				matched[a.Field] = true
			}
		}
	}
	walk(field)
	action := "update"
	if create {
		action = "create"
	}
	var out []records.IssueCause
	for _, key := range sortedKeys(matched) {
		out = append(out, records.IssueCause{Object: ref.Object, ID: ref.ID, Field: key, Action: action})
	}
	return out
}

// A nil selection means all active rows during metadata publication.
func (s calculationStep) apply(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, ids []string, capture func(string, string, json.RawMessage)) ([]string, error) {
	value, state, err := stagedComputationSQL(c, s.object, s.field, "o", s.staging)
	if err != nil {
		return nil, err
	}
	if len(s.columns) != 0 {
		return s.applyFormula(ctx, tx, c, ids, value, capture)
	}
	table, column := objectTable(s.object), attr(s.field)
	if s.staging != nil {
		column = pendingColumn(schema.AttributeColumn(s.field))
	}
	where := activeClause(s.object)
	var args []any
	if ids != nil {
		where += " AND o.id=ANY($1::text[]::uuid[])"
		args = append(args, ids)
	}
	set := column + "=v.result"
	test := "dst." + column + " IS DISTINCT FROM v.result"
	if s.mode != "sync" {
		saved := pgx.Identifier{schema.SnapshotColumn(s.field)}.Sanitize()
		if s.staging != nil {
			saved = pendingColumn(schema.SnapshotColumn(s.field))
		}
		set += "," + saved + "=v.fingerprint"
		test = "dst." + saved + " IS DISTINCT FROM v.fingerprint"
		if s.staging != nil {
			// A new capture is provisional until activation. On a repeated
			// pass the same link may still point to a changed value.
			test = "(" + test + " OR dst." + column + " IS DISTINCT FROM v.result)"
		} else if s.mode == "copy_once" {
			where += " AND o." + saved + " IS NULL"
		}
	}
	previous := ""
	if capture != nil && s.stored {
		previous = ",o." + column + " AS original"
	}
	selectValues := "SELECT o.id,(" + value + ") AS result,(" + state + ") AS fingerprint" + previous + " FROM " + table +
		" o LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE " + where
	stmt := "WITH v AS MATERIALIZED (" + selectValues + ")"
	invalid := "FALSE"
	switch s.kind {
	case "decimal":
		invalid = fmt.Sprintf("octet_length(v.result::text) > %d", fieldtypes.MaxDecimalLength)
	case "integer":
		invalid = fmt.Sprintf("v.result NOT BETWEEN -%d AND %d", fieldtypes.MaxSafeInteger, fieldtypes.MaxSafeInteger)
	}
	if s.stored {
		update := "UPDATE " + table + " dst SET " + set + " FROM v WHERE dst.id=v.id AND " + test
		// Inspect the changed values inside the publication or write transaction.
		// Never send the whole materialized table back to a publishing client.
		if ids == nil && invalid == "FALSE" {
			_, err := tx.Exec(ctx, stmt+" "+update)
			return nil, err
		}
		returnOld, readOld := "", ""
		if capture != nil {
			returnOld = ", v.original"
			readOld = ", to_jsonb(v.original)"
		}
		stmt += ", changed AS (" + update + " RETURNING dst.id, v.result" + returnOld + ") SELECT v.id::text, COALESCE(" + invalid + ",false)" + readOld + " FROM changed v"
		if ids == nil {
			stmt += " WHERE " + invalid + " LIMIT 1"
		}
	} else if invalid == "FALSE" {
		// WHERE FALSE would skip the computation. Counting its non-null
		// results forces evaluation for every affected row and accepts NULL.
		_, err := tx.Exec(ctx, stmt+" SELECT count(v.result) FROM v", args...)
		return nil, err
	} else {
		stmt += " SELECT v.id::text, true FROM v WHERE " + invalid + " LIMIT 1"
	}
	rows, err := tx.Query(ctx, stmt, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var changed []string
	for rows.Next() {
		var id string
		var overflow bool
		var old json.RawMessage
		dest := []any{&id, &overflow}
		if s.stored && capture != nil {
			dest = append(dest, &old)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		if overflow {
			return nil, resultOverflow{id}
		}
		if s.stored && capture != nil {
			capture(id, s.field, old)
		}
		changed = append(changed, id)
	}
	return changed, rows.Err()
}
