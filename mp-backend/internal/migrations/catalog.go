package migrations

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
)

// A same-shaped replacement can still have lost all its records or a column's
// contents. OIDs and attribute numbers distinguish this from a supported addition.
type relationIdentity struct {
	OID        uint32           `json:"oid"`
	Attributes map[string]int16 `json:"attributes"`
}

// The publication state and the data tables must be ordinary permanent tables.
const ordinaryRelation = `c.relkind='r' AND c.relpersistence='p' AND NOT c.relispartition AND NOT c.relrowsecurity
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits i WHERE i.inhrelid=c.oid OR i.inhparent=c.oid)`

const relationSQL = `SELECT c.relname::text,c.oid,` + ordinaryRelation + `
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname=$1 AND c.relname<>$2 AND c.relkind NOT IN ('i','I')`

const columnSQL = `SELECT attname::text,attnum,pg_catalog.format_type(atttypid,atttypmod),
 attnotnull,NOT atthasdef AND attidentity='' AND attgenerated=''
 FROM pg_catalog.pg_attribute WHERE attrelid=$1 AND attnum>0 AND NOT attisdropped`

const constraintSQL = `SELECT k.contype::text,k.conname::text,
 ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS col(num,ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=col.num ORDER BY col.ord),
 COALESCE(n.nspname::text,''), COALESCE(target.relname::text,''),
 ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS col(num,ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=col.num ORDER BY col.ord),
 k.convalidated AND k.conenforced AND NOT k.condeferrable AND NOT k.condeferred AND NOT k.conperiod
 AND (k.contype<>'f' OR (k.confupdtype='a' AND k.confdeltype='a' AND k.confmatchtype='s'))
 AND (k.contype NOT IN ('u','p') OR (idx.indisvalid AND idx.indisready AND idx.indislive
      AND NOT idx.indnullsnotdistinct AND idx.indnatts=idx.indnkeyatts)),
 COALESCE(pg_catalog.pg_get_expr(k.conbin,k.conrelid), '')
 FROM pg_catalog.pg_constraint k
 LEFT JOIN pg_catalog.pg_class target ON target.oid=k.confrelid
 LEFT JOIN pg_catalog.pg_namespace n ON n.oid=target.relnamespace
 LEFT JOIN pg_catalog.pg_index idx ON idx.indexrelid=k.conindid
 WHERE k.conrelid=$1 AND k.contype<>'n'`

type tableShape struct {
	singleton  bool
	primary    string
	types      map[string]string
	required   map[string]bool
	references map[string]string
	unique     map[string]bool
}

func expectedShape(m schema.Model, table string) tableShape {
	shape := tableShape{primary: "id", types: map[string]string{"id": "uuid"}, required: m.RequiredColumns(table), references: m.References[table], unique: m.UniqueKeys(table)}
	if m.ActiveKeys(table) {
		// Partial unique indexes are verified separately from constraints.
		shape.unique = nil
	}
	shape.required["id"] = true
	for col, kind := range m.Tables[table] {
		shape.types[col] = sqlTypeName(kind)
	}
	return shape
}

func verifyPublicationTable(ctx context.Context, tx pgx.Tx) error {
	var oid uint32
	err := tx.QueryRow(ctx, `SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname=$1 AND c.relname=$2 AND `+ordinaryRelation, Namespace, schema.PublicationTable).Scan(&oid)
	if err != nil {
		return fmt.Errorf("invalid metadata publication table: %w", err)
	}
	types := map[string]string{"singleton": "boolean", "digest": "text", "definition": "json", "model": "jsonb", "catalog_fingerprint": "text"}
	required := make(map[string]bool, len(types))
	for col := range types {
		required[col] = true
	}
	shape := tableShape{singleton: true, primary: "singleton", types: types, required: required}
	if _, err := verifyColumns(ctx, tx, schema.PublicationTable, oid, shape); err != nil {
		return err
	}
	return verifyConstraints(ctx, tx, schema.PublicationTable, oid, shape)
}

func verifyColumns(ctx context.Context, tx pgx.Tx, table string, oid uint32, shape tableShape) (map[string]int16, error) {
	rows, err := tx.Query(ctx, columnSQL, oid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]int16{}
	for rows.Next() {
		var col, actualType string
		var number int16
		var nonnull, plain bool
		if err := rows.Scan(&col, &number, &actualType, &nonnull, &plain); err != nil {
			return nil, err
		}
		if actualType != shape.types[col] || nonnull != shape.required[col] || !plain {
			return nil, fmt.Errorf("metadata column %s.%s differs from its accepted definition", table, col)
		}
		seen[col] = number
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(seen) != len(shape.types) {
		return nil, fmt.Errorf("missing accepted columns on metadata table %s", table)
	}
	return seen, nil
}

func verifyConstraints(ctx context.Context, tx pgx.Tx, table string, oid uint32, shape tableShape) error {
	rows, err := tx.Query(ctx, constraintSQL, oid)
	if err != nil {
		return err
	}
	defer rows.Close()
	pk, singleton := false, false
	refs := map[string]string{}
	unique := map[string]bool{}
	for rows.Next() {
		var kind, name, schema, target, predicate string
		var columns, targets []string
		var standard bool
		if err := rows.Scan(&kind, &name, &columns, &schema, &target, &targets, &standard, &predicate); err != nil {
			return err
		}
		key := strings.Join(columns, ",")
		switch {
		case standard && kind == "c" && shape.singleton && key == "singleton" && predicate == "singleton" && !singleton:
			singleton = true
		case standard && kind == "p" && key == shape.primary && !pk:
			pk = true
		case standard && kind == "u" && !unique[key] && quoted(name) == indexName(table, "unique", columns...):
			unique[key] = true
		case standard && kind == "f" && schema == Namespace && len(columns) == 1 && len(targets) == 1 && targets[0] == "id" && refs[key] == "":
			refs[key] = target
		default:
			return fmt.Errorf("unexpected constraint on metadata table %s", table)
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if !pk || singleton != shape.singleton || !maps.Equal(refs, shape.references) || !maps.Equal(unique, shape.unique) {
		return fmt.Errorf("metadata constraints on %s differ from its accepted definition", table)
	}
	return nil
}

// Lock the accepted relations before resolving their identities, closing the
// window between validation and DDL/commit. Concurrent data writes remain possible.
func verifyCatalog(ctx context.Context, tx pgx.Tx, model schema.Model) (string, error) {
	for _, table := range sortedKeys(model.Tables) {
		if _, err := tx.Exec(ctx, "LOCK TABLE ONLY "+qualified(table)+" IN ACCESS SHARE MODE"); err != nil {
			return "", err
		}
	}
	rows, err := tx.Query(ctx, relationSQL, Namespace, schema.PublicationTable)
	if err != nil {
		return "", err
	}
	identities := map[string]relationIdentity{}
	var name string
	var oid uint32
	var ordinary bool
	_, err = pgx.ForEachRow(rows, []any{&name, &oid, &ordinary}, func() error {
		if !ordinary || model.Tables[name] == nil {
			return fmt.Errorf("unrecognized relation %s in metadata schema", name)
		}
		identities[name] = relationIdentity{OID: oid}
		return nil
	})
	if err != nil {
		return "", err
	}
	if len(identities) != len(model.Tables) {
		return "", fmt.Errorf("missing accepted metadata table")
	}
	for _, table := range sortedKeys(identities) {
		identity := identities[table]
		shape := expectedShape(model, table)
		identity.Attributes, err = verifyColumns(ctx, tx, table, identity.OID, shape)
		if err != nil {
			return "", err
		}
		if err = verifyConstraints(ctx, tx, table, identity.OID, shape); err != nil {
			return "", err
		}
		identities[table] = identity
	}
	if model.Version >= schema.RelationIndexVersion {
		if err := verifyIndexes(ctx, tx, model); err != nil {
			return "", err
		}
	}
	encoded, err := json.Marshal(identities)
	if err != nil {
		return "", err
	}
	return digestOf(encoded), nil
}
