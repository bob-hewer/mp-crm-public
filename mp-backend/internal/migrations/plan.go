// Package migrations applies metadata-owned PostgreSQL schema changes.
package migrations

import (
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
)

// Namespace is the PostgreSQL schema exclusively owned by metadata storage.
const Namespace = "mpcrm_data"

func qualified(table string) string             { return pgx.Identifier{Namespace, table}.Sanitize() }
func quoted(name string) string                 { return pgx.Identifier{name}.Sanitize() }
func sortedKeys[V any](m map[string]V) []string { return slices.Sorted(maps.Keys(m)) }
func indexName(table, kind string, cols ...string) string {
	return quoted(schema.IndexName(table, kind, cols...))
}

// FoldedText is the exact expression matched by the duplicate query. A hash
// index supports equality even for text longer than a B-tree index tuple.
func FoldedText(column string) string {
	return "lower((btrim(" + column + "))::text COLLATE pg_catalog.pg_c_utf8)"
}

func columnList(cols []string) string {
	names := make([]string, len(cols))
	for i, col := range cols {
		names[i] = quoted(col)
	}
	return strings.Join(names, ", ")
}

// The physical model has already validated each kind. format_type spells this
// alias out in PostgreSQL's catalog. The remaining names match directly.
func sqlTypeName(kind string) string {
	if kind == "timestamptz" {
		return "timestamp with time zone"
	}
	return kind
}

type ddlStep struct {
	sql            string
	needsLifecycle bool
	table          string
	constraint     string
}

func plan(previous, next schema.Model) ([]ddlStep, error) {
	changes, err := schema.Plan(previous, next)
	if err != nil {
		return nil, err
	}
	var ddl, foreignKeys, indexes []ddlStep
	for _, d := range changes {
		table := d.Name
		alter := "ALTER TABLE " + qualified(table) + " "
		var columns []string
		for _, c := range d.Columns {
			if c.AddType == "" {
				op := " DROP NOT NULL"
				if c.Required {
					op = " SET NOT NULL"
				}
				ddl = append(ddl, ddlStep{sql: alter + "ALTER COLUMN " + quoted(c.Name) + op})
				continue
			}
			col := quoted(c.Name) + " " + sqlTypeName(c.AddType)
			if c.Required {
				col += " NOT NULL"
			}
			if d.Create {
				columns = append(columns, col)
			} else {
				ddl = append(ddl, ddlStep{sql: alter + "ADD COLUMN " + col})
				if c.Name == schema.TrashColumn && next.ActiveKeys(table) {
					// Existing tombstones must release their values before testing any
					// new key against the rows. First installations have no lifecycle.
					sql := "UPDATE " + qualified(table) + " AS o SET " + quoted(schema.TrashColumn) +
						"=true FROM mpcrm_records.lifecycle l WHERE l.id=o.id AND l.deleted_at IS NOT NULL"
					ddl = append(ddl, ddlStep{needsLifecycle: true, sql: sql})
				}
			}
		}
		for _, ref := range d.References {
			foreignKeys = append(foreignKeys, ddlStep{sql: alter + "ADD FOREIGN KEY (" + quoted(ref.Column) + ") REFERENCES " + qualified(ref.Target) + " (id)"})
		}
		for _, cols := range d.Unique.Drop {
			if previous.ActiveKeys(table) {
				ddl = append(ddl, ddlStep{sql: "DROP INDEX " + qualified(schema.IndexName(table, "unique", cols...))})
			} else {
				ddl = append(ddl, ddlStep{sql: alter + "DROP CONSTRAINT " + indexName(table, "unique", cols...)})
			}
		}
		for _, cols := range d.Unique.Add {
			constraint := schema.IndexName(table, "unique", cols...)
			if next.ActiveKeys(table) {
				sql := "CREATE UNIQUE INDEX " + quoted(constraint) + " ON " + qualified(table) + " (" + columnList(cols) + ") WHERE " + quoted(schema.TrashColumn) + " IS NULL"
				indexes = append(indexes, ddlStep{sql: sql, table: table, constraint: constraint})
				continue
			}
			clause := "CONSTRAINT " + quoted(constraint) + " UNIQUE (" + columnList(cols) + ")"
			if d.Create {
				columns = append(columns, clause)
			} else {
				ddl = append(ddl, ddlStep{sql: alter + "ADD " + clause, table: table, constraint: constraint})
			}
		}
		if d.Create {
			columns = append([]string{"id uuid CONSTRAINT " + indexName(table, "primary", "id") + " PRIMARY KEY"}, columns...)
			ddl = append(ddl, ddlStep{sql: "CREATE TABLE " + qualified(table) + " (" + strings.Join(columns, ", ") + ")"})
		}
		for _, cols := range d.Folded.Drop {
			indexes = append(indexes, ddlStep{sql: "DROP INDEX " + qualified(schema.IndexName(table, "folded", cols...))})
		}
		for _, cols := range d.Folded.Add {
			indexes = append(indexes, ddlStep{sql: "CREATE INDEX " + indexName(table, "folded", cols...) + " ON " + qualified(table) + " USING hash ((" + FoldedText(quoted(cols[0])) + "))"})
		}
		for _, cols := range d.Indexes.Drop {
			indexes = append(indexes, ddlStep{sql: "DROP INDEX " + qualified(schema.IndexName(table, "lookup", cols...))})
		}
		for _, cols := range d.Indexes.Add {
			indexes = append(indexes, ddlStep{table: table, constraint: schema.IndexName(table, "lookup", cols...), sql: "CREATE INDEX " + indexName(table, "lookup", cols...) + " ON " + qualified(table) + " (" + columnList(cols) + ")"})
		}
	}
	// References may point to a table created later in the plan.
	return append(append(ddl, foreignKeys...), indexes...), nil
}
