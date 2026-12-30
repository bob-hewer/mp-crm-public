package postgres

import (
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

// Existing rows without an explicit rank precede new links and retain the
// historical (object type, UUID) order. Physical FKs have one ordered end.
func relationPosition(b metadata.RelationBinding, alias string) string {
	if (!b.Reversed || b.InverseField == "") && b.OwnerCardinality != "many" && b.OwnerCardinality != "parents" {
		return "NULL::bigint"
	}
	return alias + "." + positionColumn(b)
}
func positionColumn(b metadata.RelationBinding) string {
	if b.OwnerCardinality == "many" || b.OwnerCardinality == "parents" {
		if b.Reversed {
			return "target_position"
		}
		return "source_position"
	}
	return pgx.Identifier{schema.InversePositionColumn(b.OwnerField)}.Sanitize()
}

func (g *recordGraph) appendMember(ep endpoint, r records.Ref) {
	_, ft, ok := g.t.cat.RecordField(ep.anchor.Object, ep.field)
	if ok && (ft.Relation == "many" || ft.Relation == "parents") && !slices.Contains(g.appended[ep], r) {
		g.appended[ep] = append(g.appended[ep], r)
	}
}

// Append on both ends under the same version locks as the edge edits. A
// membership delta may touch an unbounded inverse, so batch by physical
// binding and never fetch the full collection into the graph.
func (g *recordGraph) writeRelationOrder() error {
	type group struct{ anchors, members []string }
	batches := map[metadata.RelationBinding]*group{}
	for ep, refs := range g.appended {
		b, _ := g.t.cat.RelationBinding(ep.anchor.Object, ep.field)
		batch := batches[b]
		if batch == nil {
			batch = &group{}
			batches[b] = batch
		}
		for _, ref := range refs {
			batch.anchors = append(batch.anchors, ep.anchor.ID)
			batch.members = append(batch.members, ref.ID)
		}
	}
	for b, batch := range batches {
		table, key, value := relationStorage(b)
		pos := relationPosition(b, "e")
		sql := "WITH additions AS (SELECT anchor,member,row_number() OVER (PARTITION BY anchor ORDER BY idx) AS n FROM unnest($1::text[]::uuid[], $2::text[]::uuid[]) WITH ORDINALITY AS a(anchor,member,idx)), " +
			"tails AS (SELECT e." + key + " AS anchor,coalesce(max(" + pos + "),0) AS last FROM " + table + " e WHERE e." + key + "=ANY($1::text[]::uuid[]) GROUP BY e." + key + ") " +
			"UPDATE " + table + " e SET " + positionColumn(b) + "=t.last+a.n FROM additions a JOIN tails t USING(anchor) WHERE e." + key + "=a.anchor AND e." + value + "=a.member"
		if _, err := g.t.Exec(g.t.ctx, sql, batch.anchors, batch.members); err != nil {
			return err
		}
	}
	for ep, wanted := range g.scopes {
		if len(wanted) < 2 {
			continue
		}
		before := g.baselines[ep]
		if slices.Equal(before, wanted) || len(wanted) == len(before)+len(g.appended[ep]) && slices.Equal(wanted[:len(before)], before) && slices.Equal(wanted[len(before):], g.appended[ep]) {
			continue
		}
		if err := g.reorderMembers(ep, wanted); err != nil {
			return err
		}
	}
	return nil
}

// Number all physical slots including retained Trash members. Only permute
// the slots of the submitted active records, so restoring a record puts it
// back into its own slot. Membership verification still checks the full set.
func (g *recordGraph) reorderMembers(ep endpoint, wanted []records.Ref) error {
	b, _ := g.t.cat.RelationBinding(ep.anchor.Object, ep.field)
	table, key, value := relationStorage(b)
	pos := positionColumn(b)
	ids := make([]string, len(wanted))
	for i, r := range wanted {
		ids[i] = r.ID
	}
	stmt := "WITH ranked AS (SELECT e." + value + " AS member,row_number() OVER (ORDER BY e." + pos + " NULLS FIRST,i.object_key,i.id) AS slot FROM " + table + " e JOIN " + accountIdentities + " i ON i.id=e." + value + " WHERE e." + key + "=$1), " +
		"slots AS (SELECT member,slot,row_number() OVER(PARTITION BY member=ANY($2::text[]::uuid[]) ORDER BY slot) AS n FROM ranked), " +
		"desired AS (SELECT CASE WHEN member=ANY($2::text[]::uuid[]) THEN ($2::text[]::uuid[])[n] ELSE member END AS member,slot FROM slots) " +
		"UPDATE " + table + " e SET " + pos + "=d.slot FROM desired d WHERE e." + key + "=$1 AND e." + value + "=d.member AND e." + pos + " IS DISTINCT FROM d.slot"
	_, err := g.t.Exec(g.t.ctx, stmt, ep.anchor.ID, ids)
	return err
}
