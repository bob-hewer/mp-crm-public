package migrations

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
)

// Constraint-backed indexes are verified with their owning constraints.
// Independent indexes use default B-tree keys or one server-owned hash expression.
// Lookups cover every row. Business keys have exactly one allowed predicate.
const lookupIndexesSQL = `SELECT t.relname::text,idx.relname::text,
 ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS col(num,ord)
   JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=col.num ORDER BY col.ord),
 idx.relkind='i' AND i.indisvalid AND i.indislive AND i.indisready
 AND NOT i.indnullsnotdistinct AND NOT i.indisexclusion AND NOT i.indisreplident
 AND i.indnatts=i.indnkeyatts,
 am.amname='btree' AND i.indexprs IS NULL
 AND NOT EXISTS (SELECT FROM generate_series(0,i.indnkeyatts-1) pos
   JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[pos]
   JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[pos]
   WHERE NOT op.opcdefault OR i.indoption[pos]<>0 OR i.indcollation[pos]<>a.attcollation),
 i.indisunique,coalesce(pg_catalog.pg_get_expr(i.indpred,i.indrelid),''),
 CASE WHEN am.amname='hash' AND NOT i.indisunique AND i.indnkeyatts=1 AND i.indkey[0]=0
   AND i.indoption[0]=0 AND i.indcollation[0]='pg_catalog.pg_c_utf8'::regcollation
   AND EXISTS(SELECT FROM pg_catalog.pg_opclass op WHERE op.oid=i.indclass[0] AND op.opcdefault AND op.opcintype='text'::regtype)
 THEN pg_catalog.pg_get_expr(i.indexprs,i.indrelid) ELSE '' END
 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
 JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid
 JOIN pg_catalog.pg_am am ON am.oid=idx.relam
 JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
 WHERE n.nspname=$1 AND NOT EXISTS(SELECT FROM pg_catalog.pg_constraint k
   WHERE k.conindid=i.indexrelid AND k.contype IN ('p','u','x'))`

type lookupIndex struct {
	table, name  string
	columns      []string
	valid, plain bool
	expression   string
	unique       bool
	predicate    string
}

func loadIndexes(ctx context.Context, tx pgx.Tx) ([]lookupIndex, error) {
	rows, err := tx.Query(ctx, lookupIndexesSQL, Namespace)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (lookupIndex, error) {
		var idx lookupIndex
		err := row.Scan(&idx.table, &idx.name, &idx.columns, &idx.valid, &idx.plain, &idx.unique, &idx.predicate, &idx.expression)
		return idx, err
	})
}

func verifyIndexes(ctx context.Context, tx pgx.Tx, m schema.Model) error {
	actual, err := loadIndexes(ctx, tx)
	if err != nil {
		return err
	}
	expected := map[string]bool{}
	for table, groups := range m.Indexes {
		for _, group := range groups {
			expected[schema.IndexName(table, "lookup", group...)] = true
		}
	}
	for table, groups := range m.Unique {
		if !m.ActiveKeys(table) {
			continue
		}
		for _, group := range groups {
			expected[schema.IndexName(table, "unique", group...)] = true
		}
	}
	type foldedIndex struct{ table, expr string }
	folded := map[string]foldedIndex{}
	for table, groups := range m.Folded {
		for _, cols := range groups {
			name := schema.IndexName(table, "folded", cols...)
			expected[name] = true
			// pg_get_expr prints the canonical expression without redundant text
			// casts. Folded columns have validated, unquoted a_ identifiers.
			folded[name] = foldedIndex{table, "lower((btrim(" + cols[0] + ") COLLATE pg_c_utf8))"}
		}
	}
	for _, idx := range actual {
		if item, ok := folded[idx.name]; ok {
			if !idx.valid || idx.table != item.table || idx.predicate != "" || idx.expression != item.expr {
				return fmt.Errorf("unexpected folded index %s on metadata table %s", idx.name, idx.table)
			}
			delete(expected, idx.name)
			continue
		}
		kind, predicate := "lookup", ""
		if idx.unique {
			kind, predicate = "unique", "("+schema.TrashColumn+" IS NULL)"
		}
		if !idx.valid || !idx.plain || idx.predicate != predicate || !expected[idx.name] || schema.IndexName(idx.table, kind, idx.columns...) != idx.name {
			return fmt.Errorf("unexpected index %s on metadata table %s", idx.name, idx.table)
		}
		delete(expected, idx.name)
	}
	if len(expected) != 0 {
		return fmt.Errorf("missing accepted metadata indexes: %s", strings.Join(sortedKeys(expected), ", "))
	}
	return nil
}

// These two pre-versioned indexes were created outside the former model. The
// old fingerprint excluded independent indexes. Verify their exact shape
// before transferring them to the new model without rebuilding them.
func adoptMembershipIndexes(ctx context.Context, tx pgx.Tx, previous schema.Model) (schema.Model, error) {
	actual, err := loadIndexes(ctx, tx)
	if err != nil {
		return previous, err
	}
	legacy := map[string]string{"acl_role_users_by_user": "rel_role__users", "acl_group_users_by_user": "rel_group__users"}
	previous.Version = schema.RelationIndexVersion
	previous.Indexes = map[string][][]string{}
	for _, idx := range actual {
		if !idx.valid || !idx.plain || idx.unique || idx.predicate != "" || legacy[idx.name] != idx.table || !slices.Equal(idx.columns, []string{"target_id", "source_id"}) {
			return previous, fmt.Errorf("unrecognized pre-upgrade index %s on %s", idx.name, idx.table)
		}
		_, err := tx.Exec(ctx, "ALTER INDEX "+qualified(idx.name)+" RENAME TO "+indexName(idx.table, "lookup", idx.columns...))
		if err != nil {
			return previous, err
		}
		previous.Indexes[idx.table] = append(previous.Indexes[idx.table], idx.columns)
	}
	return previous, nil
}
