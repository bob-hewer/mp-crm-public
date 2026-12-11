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

func plan(previous, next schema.Model) ([]string, error) {
	changes, err := schema.Plan(previous, next)
	if err != nil {
		return nil, err
	}
	var ddl, foreignKeys, indexes []string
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
				ddl = append(ddl, alter+"ALTER COLUMN "+quoted(c.Name)+op)
				continue
			}
			col := quoted(c.Name) + " " + sqlTypeName(c.AddType)
			if c.Required {
				col += " NOT NULL"
			}
			if d.Create {
				columns = append(columns, col)
			} else {
				ddl = append(ddl, alter+"ADD COLUMN "+col)
			}
		}
		for _, ref := range d.References {
			foreignKeys = append(foreignKeys, alter+"ADD FOREIGN KEY ("+quoted(ref.Column)+") REFERENCES "+qualified(ref.Target)+" (id)")
		}
		for _, cols := range d.Unique.Drop {
			ddl = append(ddl, alter+"DROP CONSTRAINT "+indexName(table, "unique", cols...))
		}
		for _, cols := range d.Unique.Add {
			clause := "CONSTRAINT " + indexName(table, "unique", cols...) + " UNIQUE (" + columnList(cols) + ")"
			if d.Create {
				columns = append(columns, clause)
			} else {
				ddl = append(ddl, alter+"ADD "+clause)
			}
		}
		if d.Create {
			columns = append([]string{"id uuid CONSTRAINT " + indexName(table, "primary", "id") + " PRIMARY KEY"}, columns...)
			ddl = append(ddl, "CREATE TABLE "+qualified(table)+" ("+strings.Join(columns, ", ")+")")
		}
		for _, cols := range d.Indexes.Drop {
			indexes = append(indexes, "DROP INDEX "+qualified(schema.IndexName(table, "lookup", cols...)))
		}
		for _, cols := range d.Indexes.Add {
			indexes = append(indexes, "CREATE INDEX "+indexName(table, "lookup", cols...)+" ON "+qualified(table)+" ("+columnList(cols)+")")
		}
	}
	// References may point to a table created later in the plan.
	return append(append(ddl, foreignKeys...), indexes...), nil
}
