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

const columnSQL = `SELECT attrelid,attname::text,attnum,pg_catalog.format_type(atttypid,atttypmod),
 attnotnull,NOT atthasdef AND attidentity='' AND attgenerated=''
 FROM pg_catalog.pg_attribute WHERE attrelid=ANY($1::oid[]) AND attnum>0 AND NOT attisdropped`

const constraintSQL = `SELECT k.conrelid,k.contype::text,k.conname::text,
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
 WHERE k.conrelid=ANY($1::oid[]) AND k.contype<>'n'`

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
	tables, err := readCatalogTables(ctx, tx, []uint32{oid})
	if err != nil {
		return err
	}
	_, err = tables[oid].verify(schema.PublicationTable, shape)
	return err
}

type catalogColumn struct {
	name           string
	number         int16
	dataType       string
	nonnull, plain bool
}

type catalogConstraint struct {
	kind, name, schema, target, predicate string
	columns, targets                      []string
	standard                              bool
}

type catalogTable struct {
	columns     []catalogColumn
	constraints []catalogConstraint
}

// Fetch both sets once for the locked relations. Initialize every table so
// a missing set of constraints is still checked against its expected shape.
func readCatalogTables(ctx context.Context, tx pgx.Tx, oids []uint32) (map[uint32]*catalogTable, error) {
	tables := make(map[uint32]*catalogTable, len(oids))
	for _, oid := range oids {
		tables[oid] = new(catalogTable)
	}
	if len(oids) == 0 {
		return tables, nil
	}
	rows, err := tx.Query(ctx, columnSQL, oids)
	if err != nil {
		return nil, err
	}
	var oid uint32
	var col catalogColumn
	_, err = pgx.ForEachRow(rows, []any{&oid, &col.name, &col.number, &col.dataType, &col.nonnull, &col.plain}, func() error {
		tables[oid].columns = append(tables[oid].columns, col)
		return nil
	})
	if err != nil {
		return nil, err
	}
	rows, err = tx.Query(ctx, constraintSQL, oids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var c catalogConstraint
		if err := rows.Scan(&oid, &c.kind, &c.name, &c.columns, &c.schema, &c.target, &c.targets, &c.standard, &c.predicate); err != nil {
			return nil, err
		}
		tables[oid].constraints = append(tables[oid].constraints, c)
	}
	return tables, rows.Err()
}

func (t *catalogTable) verify(table string, shape tableShape) (map[string]int16, error) {
	seen := make(map[string]int16, len(shape.types))
	for _, col := range t.columns {
		if col.dataType != shape.types[col.name] || col.nonnull != shape.required[col.name] || !col.plain {
			return nil, fmt.Errorf("metadata column %s.%s differs from its accepted definition", table, col.name)
		}
		seen[col.name] = col.number
	}
	if len(seen) != len(shape.types) {
		return nil, fmt.Errorf("missing accepted columns on metadata table %s", table)
	}
	pk, singleton := false, false
	refs := map[string]string{}
	unique := map[string]bool{}
	for _, c := range t.constraints {
		key := strings.Join(c.columns, ",")
		switch {
		case c.standard && c.kind == "c" && shape.singleton && key == "singleton" && c.predicate == "singleton" && !singleton:
			singleton = true
		case c.standard && c.kind == "p" && key == shape.primary && !pk:
			pk = true
		case c.standard && c.kind == "u" && !unique[key] && quoted(c.name) == indexName(table, "unique", c.columns...):
			unique[key] = true
		case c.standard && c.kind == "f" && c.schema == Namespace && len(c.columns) == 1 && len(c.targets) == 1 && c.targets[0] == "id" && refs[key] == "":
			refs[key] = c.target
		default:
			return nil, fmt.Errorf("unexpected constraint on metadata table %s", table)
		}
	}
	if !pk || singleton != shape.singleton || !maps.Equal(refs, shape.references) || !maps.Equal(unique, shape.unique) {
		return nil, fmt.Errorf("metadata constraints on %s differ from its accepted definition", table)
	}
	return seen, nil
}

// Lock the accepted relations before resolving their identities, closing the
// window between validation and DDL/commit. Concurrent data writes remain possible.
func verifyCatalog(ctx context.Context, tx pgx.Tx, model schema.Model) (string, error) {
	names := sortedKeys(model.Tables)
	if len(names) != 0 {
		locks := make([]string, len(names))
		for i, table := range names {
			locks[i] = "ONLY " + qualified(table)
		}
		if _, err := tx.Exec(ctx, "LOCK TABLE "+strings.Join(locks, ", ")+" IN ACCESS SHARE MODE"); err != nil {
			return "", err
		}
	}
	rows, err := tx.Query(ctx, relationSQL, Namespace, schema.PublicationTable)
	if err != nil {
		return "", err
	}
	identities := make(map[string]relationIdentity, len(names))
	oids := make([]uint32, 0, len(names))
	var name string
	var oid uint32
	var ordinary bool
	_, err = pgx.ForEachRow(rows, []any{&name, &oid, &ordinary}, func() error {
		if !ordinary || model.Tables[name] == nil {
			return fmt.Errorf("unrecognized relation %s in metadata schema", name)
		}
		identities[name] = relationIdentity{OID: oid}
		oids = append(oids, oid)
		return nil
	})
	if err != nil {
		return "", err
	}
	if len(identities) != len(model.Tables) {
		return "", fmt.Errorf("missing accepted metadata table")
	}
	tables, err := readCatalogTables(ctx, tx, oids)
	if err != nil {
		return "", err
	}
	for _, table := range names {
		identity := identities[table]
		identity.Attributes, err = tables[identity.OID].verify(table, expectedShape(model, table))
		if err != nil {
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
