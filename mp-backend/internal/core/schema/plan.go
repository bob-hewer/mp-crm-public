package schema

import (
	"fmt"
	"strings"
)

// TableChange describes only differences in accepted storage. A new table's
// implicit UUID primary key is part of Model and does not appear in Columns.
type TableChange struct {
	Name                    string
	Create                  bool
	Columns                 []ColumnChange
	References              []Reference
	Unique, Indexes, Folded KeyChanges
}

// AddType is empty when an existing column changes requiredness.
type ColumnChange struct {
	Name, AddType string
	Required      bool
}
type Reference struct{ Column, Target string }
type KeyChanges struct{ Drop, Add [][]string }

func (k KeyChanges) changed() bool { return len(k.Drop) > 0 || len(k.Add) > 0 }

// Plan permits additive storage and changes to field constraints. Existing
// tables, column types and reference bindings require an explicit migration.
func Plan(previous, next Model) ([]TableChange, error) {
	if err := previous.Validate(); err != nil {
		return nil, err
	}
	if err := next.Validate(); err != nil {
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
	var changes []TableChange
	for _, table := range sortedKeys(next.Tables) {
		d := TableChange{Name: table, Create: previous.Tables[table] == nil}
		before, after := previous.RequiredColumns(table), next.RequiredColumns(table)
		for _, col := range sortedKeys(next.Tables[table]) {
			_, exists := previous.Tables[table][col]
			if exists && before[col] == after[col] {
				continue
			}
			ch := ColumnChange{Name: col, Required: after[col]}
			if !exists {
				ch.AddType = next.Tables[table][col]
			}
			d.Columns = append(d.Columns, ch)
		}
		for _, col := range sortedKeys(next.References[table]) {
			if previous.References[table][col] == "" {
				d.References = append(d.References, Reference{Column: col, Target: next.References[table][col]})
			}
		}
		d.Unique = keyChanges(previous.Unique[table], next.Unique[table])
		// Transition from full-table constraints to active-only indexes even
		// when the declared field list and metadata digest are unchanged.
		if !d.Create && previous.ActiveKeys(table) != next.ActiveKeys(table) {
			d.Unique.Drop = keyChanges(previous.Unique[table], nil).Drop
			d.Unique.Add = keyChanges(nil, next.Unique[table]).Add
		}
		for _, cols := range d.Unique.Drop {
			if len(cols) == 1 && (table == ObjectTable("Role") && cols[0] == AttributeColumn("key") || table == ObjectTable("User") && cols[0] == AttributeColumn("login")) {
				return nil, fmt.Errorf("cannot remove IAM identity key from %s", table)
			}
		}
		d.Indexes = keyChanges(previous.Indexes[table], next.Indexes[table])
		d.Folded = keyChanges(previous.Folded[table], next.Folded[table])
		if d.Folded.changed() || d.Create || len(d.Columns) > 0 || len(d.References) > 0 || d.Unique.changed() || d.Indexes.changed() {
			changes = append(changes, d)
		}
	}
	return changes, nil
}

func keyChanges(beforeGroups, afterGroups [][]string) KeyChanges {
	before, after := uniqueGroups(beforeGroups), uniqueGroups(afterGroups)
	var d KeyChanges
	for _, key := range sortedKeys(before) {
		if !after[key] {
			d.Drop = append(d.Drop, strings.Split(key, ","))
		}
	}
	for _, key := range sortedKeys(after) {
		if !before[key] {
			d.Add = append(d.Add, strings.Split(key, ","))
		}
	}
	return d
}
