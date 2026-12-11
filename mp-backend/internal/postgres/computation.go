package postgres

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

type calculationStep struct {
	object, field, mode string
	stored              bool
	paths               [][]metadata.RelationBinding
}

// The catalog has already checked cycles and path types. Include virtual
// intermediates so a distant edit also invalidates their stored consumers.
func calculationPlan(c *metadata.Catalog) []calculationStep {
	var steps []calculationStep
	seen := map[[2]string]bool{}
	var visit func(string, string)
	visit = func(object, key string) {
		id := [2]string{object, key}
		if seen[id] {
			return
		}
		seen[id] = true
		calc, ok := c.Computation(object, key)
		if !ok {
			return
		}
		step := calculationStep{object: object, field: key, mode: calc.Mode, stored: calc.Stored}
		for _, dep := range calc.Program.Dependencies {
			target := object
			var hops []metadata.RelationBinding
			for _, name := range strings.Split(dep, ".") {
				b, link := c.RelationBinding(target, name)
				if !link {
					// Even a one-time capture must wait for its computed input
					// when both records are created by the same graph.
					if _, ft, ok := c.RecordField(target, name); ok && len(ft.Attributes) == 1 && ft.Attributes[0].Kind == "result" {
						visit(target, name)
					}
					break
				}
				hops = append(hops, b)
				target = b.TargetObject
			}
			// Captures depend on the identities along the path. Editing
			// the terminal row never invalidates an existing snapshot.
			if calc.Mode != "sync" && len(hops) > 0 {
				hops = hops[:len(hops)-1]
			}
			if len(hops) > 0 {
				step.paths = append(step.paths, hops)
			}
		}
		steps = append(steps, step)
	}
	for _, object := range slices.Sorted(c.RecordObjects()) {
		fields, _ := c.RecordFields(object)
		for _, key := range fields {
			if calc, ok := c.Computation(object, key); ok && calc.Stored {
				visit(object, key)
			}
		}
	}
	return steps
}

// Publication owns the schema lock and transaction. A failure during the
// rebuild must roll back the metadata and the physical change together.
func rebuildComputations(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	for _, step := range calculationPlan(c) {
		if !step.stored {
			continue
		}
		if _, err := step.apply(ctx, tx, c, nil); err != nil {
			return err
		}
	}
	return nil
}

type dirtyRows map[string]map[string]bool

func (d dirtyRows) add(r records.Ref) {
	if d[r.Object] == nil {
		d[r.Object] = map[string]bool{}
	}
	d[r.Object][r.ID] = true
}

// Both endpoints of an exposed inverse are already in changed, including
// the previous parent whose edge is no longer traversable in the final graph.
func (t *recordTx) refreshComputations(changed map[records.Ref]bool) error {
	if len(t.calculations) == 0 {
		return nil
	}
	dirty := dirtyRows{}
	derived := map[string]bool{}
	for r := range changed {
		dirty.add(r)
	}
	for _, step := range t.calculations {
		candidates := dirtyRows{}
		for id := range dirty[step.object] {
			candidates.add(records.Ref{Object: step.object, ID: id})
		}
		for _, path := range step.paths {
			// A change halfway along a path is itself an invalidation, even
			// when the terminal record did not change.
			suffix := map[string]bool{}
			for i := len(path) - 1; i >= 0; i-- {
				hop := path[i]
				for id := range dirty[hop.TargetObject] {
					suffix[id] = true
				}
				if len(suffix) == 0 {
					continue
				}
				hop.Reversed = !hop.Reversed
				parents, err := t.membersByAnchor(sortedKeys(suffix), hop)
				if err != nil {
					return err
				}
				suffix = map[string]bool{}
				for _, refs := range parents {
					for _, r := range refs {
						suffix[r.ID] = true
					}
				}
			}
			for id := range suffix {
				candidates.add(records.Ref{Object: step.object, ID: id})
			}
		}
		ids := sortedKeys(candidates[step.object])
		if len(ids) == 0 {
			continue
		}
		if step.stored {
			var err error
			ids, err = step.apply(t.ctx, t.Tx, t.cat, ids)
			if err != nil {
				return err
			}
		}
		for _, id := range ids {
			r := records.Ref{Object: step.object, ID: id}
			dirty.add(r)
			if step.stored && !changed[r] {
				derived[id] = true
			}
		}
	}
	// Stored changes outside the submitted graph must invalidate stale
	// versions. Do not rewrite audit inputs after evaluating their consumers.
	if len(derived) > 0 {
		_, err := t.Exec(t.ctx, "INSERT INTO "+lifecycle+"(id,version) SELECT unnest($1::text[])::uuid,2 ON CONFLICT(id) DO UPDATE SET version="+lifecycle+".version+1", sortedKeys(derived))
		return err
	}
	return nil
}

// nil ids denotes a full publication rebuild. Compare link identities, never
// the copied value. A linked NULL is a legitimate first capture.
func (s calculationStep) apply(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, ids []string) ([]string, error) {
	value, state, err := computationSQL(c, s.object, s.field, "o")
	if err != nil {
		return nil, err
	}
	table, column := objectTable(s.object), attr(s.field)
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
		set += "," + saved + "=v.fingerprint"
		test = "dst." + saved + " IS DISTINCT FROM v.fingerprint"
		if s.mode == "copy_once" {
			where += " AND o." + saved + " IS NULL"
		}
	}
	stmt := "WITH v AS MATERIALIZED (SELECT o.id,(" + value + ") AS result,(" + state + ") AS fingerprint FROM " + table +
		" o LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE " + where + ") UPDATE " + table + " dst SET " + set + " FROM v WHERE dst.id=v.id AND " + test
	if ids == nil {
		_, err := tx.Exec(ctx, stmt, args...)
		return nil, err
	}
	rows, err := tx.Query(ctx, stmt+" RETURNING dst.id::text", args...)
	if err != nil {
		return nil, fmt.Errorf("refresh %s.%s: %w", s.object, s.field, err)
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
