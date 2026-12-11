// Package migrations applies metadata-owned PostgreSQL schema changes.
package migrations

import (
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Namespace is the PostgreSQL schema exclusively owned by metadata storage.
const Namespace = "mpcrm_data"
const publicationName = "publication_state"
const indexPrefix = "mpcrm_idx_"

// Model describes only metadata-owned storage. Each table implicitly has an id UUID primary key.
type Model struct {
	Version    int                          `json:"version,omitempty"`
	Indexes    map[string][][]string        `json:"indexes,omitempty"`
	Tables     map[string]map[string]string `json:"tables"`
	References map[string]map[string]string `json:"references,omitempty"`
	Required   map[string][]string          `json:"required,omitempty"`
	Unique     map[string][][]string        `json:"unique,omitempty"`
}

// RelationIndexVersion tracks the physical projection independently of the
// metadata definition digest. Old receipts have an implicit version of zero.
const RelationIndexVersion = 1

var identifier = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)

// format_type emits the server's SQL spelling; the keys are the metadata storage vocabulary.
var columnTypes = map[string]string{
	"text": "text", "uuid": "uuid", "numeric": "numeric", "bigint": "bigint", "boolean": "boolean",
	"date": "date", "timestamptz": "timestamp with time zone", "jsonb": "jsonb",
}

func qualified(table string) string             { return pgx.Identifier{Namespace, table}.Sanitize() }
func quoted(name string) string                 { return pgx.Identifier{name}.Sanitize() }
func sortedKeys[V any](m map[string]V) []string { return slices.Sorted(maps.Keys(m)) }

// Index relations share a namespace with tables. Giving index-backed constraints
// a separate prefix lets objects such as UserPkey coexist with User's primary key.
func indexName(table, kind string, columns ...string) string {
	return quoted(rawIndexName(table, kind, columns...))
}
func rawIndexName(table, kind string, columns ...string) string {
	signature := table + ":" + kind + ":" + strings.Join(columns, ",")
	return indexPrefix + digestOf([]byte(signature))[:48]
}

// UniqueConstraintName is the PostgreSQL diagnostic name for a unique field key.
func UniqueConstraintName(table string, columns ...string) string {
	return rawIndexName(table, "unique", columns...)
}

func (m Model) validate() error {
	if m.Version != 0 && m.Version != RelationIndexVersion || m.Version == 0 && len(m.Indexes) != 0 {
		return fmt.Errorf("unsupported metadata storage version %d or index specification", m.Version)
	}
	if m.Tables == nil {
		return fmt.Errorf("metadata storage model has no table map")
	}
	for _, table := range sortedKeys(m.Tables) {
		if !identifier.MatchString(table) || table == publicationName || strings.HasPrefix(table, indexPrefix) {
			return fmt.Errorf("invalid metadata table %q", table)
		}
		if m.Tables[table] == nil {
			return fmt.Errorf("missing column map for %s", table)
		}
		for _, col := range sortedKeys(m.Tables[table]) {
			switch col {
			case "id", "ctid", "xmin", "xmax", "cmin", "cmax", "tableoid":
				return fmt.Errorf("reserved column %s.%s", table, col)
			}
			if !identifier.MatchString(col) || columnTypes[m.Tables[table][col]] == "" {
				return fmt.Errorf("invalid metadata column %s.%s or its type", table, col)
			}
		}
	}
	for _, source := range sortedKeys(m.References) {
		if m.Tables[source] == nil || len(m.References[source]) == 0 {
			return fmt.Errorf("invalid reference map for %s", source)
		}
		for _, col := range sortedKeys(m.References[source]) {
			target := m.References[source][col]
			if (col != "id" && m.Tables[source][col] != "uuid") || m.Tables[target] == nil {
				return fmt.Errorf("invalid reference %s.%s to %s", source, col, target)
			}
		}
	}
	for table, cols := range m.Required {
		if len(cols) == 0 || !validGroup(m.Tables[table], cols) {
			return fmt.Errorf("invalid required columns for %s", table)
		}
	}
	for _, byTable := range []map[string][][]string{m.Unique, m.Indexes} {
		for table, groups := range byTable {
			if len(groups) == 0 || len(uniqueGroups(groups)) != len(groups) {
				return fmt.Errorf("invalid index groups for %s", table)
			}
			for _, cols := range groups {
				if !validGroup(m.Tables[table], cols) {
					return fmt.Errorf("invalid index columns for %s", table)
				}
			}
		}
	}
	return nil
}

// A comma cannot occur in a validated column name. Preserve column order within each key.
func uniqueGroups(groups [][]string) map[string]bool {
	out := make(map[string]bool, len(groups))
	for _, cols := range groups {
		out[strings.Join(cols, ",")] = true
	}
	return out
}
func validGroup(columns map[string]string, group []string) bool {
	seen := map[string]bool{}
	for _, name := range group {
		if columns[name] == "" || seen[name] {
			return false
		}
		seen[name] = true
	}
	return len(group) > 0
}
func requiredSet(names []string) map[string]bool {
	set := map[string]bool{}
	for _, name := range names {
		set[name] = true
	}
	return set
}

// Physical models may tighten or relax their declared NOT NULL and UNIQUE constraints.
// PostgreSQL validates current rows without a backfill in the publication transaction.
// Accepted tables, columns, types, primary keys and reference bindings stay fixed.
func plan(previous, next Model) ([]string, error) {
	if err := previous.validate(); err != nil {
		return nil, err
	}
	if err := next.validate(); err != nil {
		return nil, err
	}
	for _, table := range sortedKeys(previous.Tables) {
		if next.Tables[table] == nil {
			return nil, fmt.Errorf("removing table %s requires an explicit migration", table)
		}
		if previous.References[table]["id"] != next.References[table]["id"] {
			return nil, fmt.Errorf("changing the identity reference on %s requires an explicit migration", table)
		}
		for _, col := range sortedKeys(previous.Tables[table]) {
			if previous.Tables[table][col] != next.Tables[table][col] || previous.References[table][col] != next.References[table][col] {
				return nil, fmt.Errorf("changing storage for %s.%s requires an explicit migration", table, col)
			}
		}
	}
	var ddl, foreignKeys, indexes []string
	for _, table := range sortedKeys(next.Tables) {
		var columns []string
		alter := "ALTER TABLE " + qualified(table) + " "
		beforeRequired, afterRequired := requiredSet(previous.Required[table]), requiredSet(next.Required[table])
		for _, col := range sortedKeys(next.Tables[table]) {
			if _, exists := previous.Tables[table][col]; exists {
				if beforeRequired[col] != afterRequired[col] {
					operation := " DROP NOT NULL"
					if afterRequired[col] {
						operation = " SET NOT NULL"
					}
					ddl = append(ddl, alter+"ALTER COLUMN "+quoted(col)+operation)
				}
				continue
			}
			column := quoted(col) + " " + columnTypes[next.Tables[table][col]]
			if afterRequired[col] {
				column += " NOT NULL"
			}
			if previous.Tables[table] == nil {
				columns = append(columns, column)
			} else {
				ddl = append(ddl, alter+"ADD COLUMN "+column)
			}
		}
		for _, col := range sortedKeys(next.References[table]) {
			if previous.References[table][col] == "" {
				foreignKeys = append(foreignKeys, "ALTER TABLE "+qualified(table)+" ADD FOREIGN KEY ("+quoted(col)+") REFERENCES "+qualified(next.References[table][col])+" (id)")
			}
		}
		beforeUnique, afterUnique := uniqueGroups(previous.Unique[table]), uniqueGroups(next.Unique[table])
		for _, key := range sortedKeys(beforeUnique) {
			if !afterUnique[key] {
				ddl = append(ddl, alter+"DROP CONSTRAINT "+indexName(table, "unique", strings.Split(key, ",")...))
			}
		}
		for _, key := range sortedKeys(afterUnique) {
			if beforeUnique[key] {
				continue
			}
			group := strings.Split(key, ",")
			name := indexName(table, "unique", group...)
			names := make([]string, len(group))
			for i, col := range group {
				names[i] = quoted(col)
			}
			clause := "CONSTRAINT " + name + " UNIQUE (" + strings.Join(names, ", ") + ")"
			if previous.Tables[table] == nil {
				columns = append(columns, clause)
			} else {
				ddl = append(ddl, alter+"ADD "+clause)
			}
		}
		if previous.Tables[table] == nil {
			columns = append([]string{"id uuid CONSTRAINT " + indexName(table, "primary", "id") + " PRIMARY KEY"}, columns...)
			ddl = append(ddl, "CREATE TABLE "+qualified(table)+" ("+strings.Join(columns, ", ")+")")
		}
		beforeIndexes, afterIndexes := uniqueGroups(previous.Indexes[table]), uniqueGroups(next.Indexes[table])
		for _, key := range sortedKeys(beforeIndexes) {
			if !afterIndexes[key] {
				indexes = append(indexes, "DROP INDEX "+qualified(rawIndexName(table, "lookup", strings.Split(key, ",")...)))
			}
		}
		for _, key := range sortedKeys(afterIndexes) {
			if beforeIndexes[key] {
				continue
			}
			group := strings.Split(key, ",")
			names := make([]string, len(group))
			for i, col := range group {
				names[i] = quoted(col)
			}
			indexes = append(indexes, "CREATE INDEX "+indexName(table, "lookup", group...)+" ON "+qualified(table)+" ("+strings.Join(names, ", ")+")")
		}
	}
	return append(append(ddl, foreignKeys...), indexes...), nil
}
