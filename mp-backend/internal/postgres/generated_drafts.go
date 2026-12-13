package postgres

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

var _ drafts.ReservationBackend = (*RecordRepository)(nil)

// A cancellation can otherwise miss the first (still uncommitted) reservation
// of a concurrent patch. All writers take the root lock before touching rows.
func lockDraftNumbers(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('draft-reservation:'||$1::text,0))", id)
	return err
}

func (r *RecordRepository) ReserveDraft(ctx context.Context, p iam.Principal, s drafts.Snapshot) error {
	c := r.snapshot()
	if c == nil {
		return records.ErrUnavailable
	}
	if m := r.modelFor(c); m != nil && len(m.generators[s.Root.Object]) == 0 && !slices.ContainsFunc(s.Related, func(n records.Node) bool { return len(m.generators[n.Object]) > 0 }) {
		return nil
	}
	scope := drafts.ForPrincipal(p).Scope()
	root := records.Ref{Object: s.Root.Object, ID: s.ID}
	return r.runMutation(ctx, p, s.Root.Object, func(t *recordTx) error {
		if err := t.allow(root.Object, "create"); err != nil {
			return err
		}
		if t.draftExpiry == nil {
			return records.ErrUnavailable
		}
		if err := lockDraftNumbers(ctx, t.Tx, s.ID); err != nil {
			return err
		}
		deadline, err := t.draftExpiry(ctx, scope, root)
		// Keyed Open replays its original allocation UUID even after closure.
		// Such a receipt does not authorize creation of a fresh reservation.
		if err != nil || deadline.IsZero() {
			return err
		}
		for _, n := range append([]records.Node{s.Root}, s.Related...) {
			if len(t.generators[n.Object]) == 0 {
				continue
			}
			if err := t.allow(n.Object, "create"); err != nil {
				return err
			}
			for _, g := range t.generators[n.Object] {
				var reserved bool
				if err = t.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+draftReservations+`
 WHERE draft_id=$1 AND node_id=$2 AND field_key=$3 AND object_key=$4 AND owner_scope=$5)`, s.ID, n.ID, g.key, n.Object, scope).Scan(&reserved); err != nil {
					return err
				}
				if reserved {
					continue
				}
				v, err := g.generate(ctx, t.Tx, n.Object)
				if err != nil {
					return err
				}
				result, err := t.Exec(ctx, `INSERT INTO `+draftReservations+`
 (owner_scope,root_object,draft_id,object_key,node_id,field_key,number,uuid_value,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,NULLIF($8,'')::uuid,$9)
 ON CONFLICT(draft_id,node_id,field_key) DO NOTHING`, scope, root.Object, s.ID, n.Object, n.ID, g.key, v.Number, v.UUID, deadline)
				if err != nil {
					return err
				}
				if result.RowsAffected() != 1 {
					return records.ErrInvalid
				}
			}
		}
		return nil
	})
}

func (g *recordGraph) writeGenerated() error {
	t := g.t
	if len(t.generators) == 0 {
		return nil
	}
	frozen := strings.HasPrefix(t.replayKey, "\x01draft:") && strings.HasSuffix(t.replayKey, ":"+g.root.ID)
	scope := drafts.ForPrincipal(t.actor).Scope()
	if frozen {
		if err := lockDraftNumbers(t.ctx, t.Tx, g.root.ID); err != nil {
			return err
		}
	}
	for _, id := range sortedKeys(g.nodes) {
		n := g.nodes[id]
		if !n.create {
			continue
		}
		for _, gen := range t.generators[n.ref.Object] {
			var v generatedValue
			err := pgx.ErrNoRows
			if frozen {
				err = t.QueryRow(t.ctx, `DELETE FROM `+draftReservations+`
 WHERE owner_scope=$1 AND root_object=$2 AND draft_id=$3 AND object_key=$4 AND node_id=$5 AND field_key=$6
 RETURNING number,coalesce(uuid_value::text,'')`, scope, g.root.Object, g.root.ID, n.ref.Object, n.ref.ID, gen.key).Scan(&v.Number, &v.UUID)
			}
			if errors.Is(err, pgx.ErrNoRows) {
				v, err = gen.generate(t.ctx, t.Tx, n.ref.Object)
			}
			if err != nil {
				return err
			}
			if err = gen.persist(t.ctx, t.Tx, n.ref, v); err != nil {
				return err
			}
			if gen.kind != "expression" {
				t.trackChange(n.ref).After.Columns[gen.key] = nil
			}
		}
	}
	if frozen {
		// A successful graph can omit nodes reserved by an earlier patch. Only
		// the numbers still present after consumption can go back into the pool.
		_, err := t.Exec(t.ctx, releaseReservation, scope, g.root.Object, g.root.ID)
		return err
	}
	return nil
}

func (in *ruleInputs) loadReserved(ref records.Ref) error {
	t := in.t
	gens := t.generators[ref.Object]
	if len(gens) == 0 {
		return nil
	}
	root := in.draft.Root().Ref()
	rows, err := t.Query(t.ctx, `SELECT field_key,number,coalesce(uuid_value::text,'') FROM `+draftReservations+`
 WHERE owner_scope=$1 AND root_object=$2 AND draft_id=$3 AND object_key=$4 AND node_id=$5`, drafts.ForPrincipal(t.actor).Scope(), root.Object, root.ID, ref.Object, ref.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		var v generatedValue
		if err := rows.Scan(&key, &v.Number, &v.UUID); err != nil {
			return err
		}
		gen, ok := findGenerator(gens, key)
		if !ok || ((v.Number == nil) != (gen.kind == "uuid")) {
			continue
		}
		if gen.kind == "expression" {
			if in.numbers == nil {
				in.numbers = map[endpoint]int64{}
			}
			in.numbers[endpoint{ref, key}] = *v.Number
		} else if in.available(ref, key, key) {
			in.values[ref][key] = gen.display(v)
		}
	}
	return rows.Err()
}

func (in *ruleInputs) numberInput(ep endpoint, draft bool, dep string, digits int) (expressions.Value, error) {
	n, ok := in.numbers[ep]
	if !ok && !draft {
		err := in.t.QueryRow(in.t.ctx, "SELECT number FROM "+recordNumbers+" WHERE record_id=$1 AND field_key=$2", ep.anchor.ID, ep.field).Scan(&n)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return expressions.Value{}, err
		}
		ok = err == nil
	}
	if !ok {
		return expressions.Value{}, records.ErrNotFound
	}
	if dep == formula.NumberTextInput {
		return expressions.Value{Kind: "text", Data: fmt.Sprintf("%0*d", digits, n)}, nil
	}
	return expressions.Value{Kind: "integer", Data: n}, nil
}
