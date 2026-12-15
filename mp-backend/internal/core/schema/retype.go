package schema

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"mpcrm/internal/core/metadata"
)

type ColumnRename struct {
	Table, From, To string
}

// RetainArchivedColumns carries historical values into a fresh projection.
// Authored fields describe only the active columns. Permission-only changes
// also need the archived ones when checking that storage stays unchanged.
func (next Model) RetainArchivedColumns(previous Model) {
	for table, cols := range previous.Tables {
		for col, typ := range cols {
			if strings.HasPrefix(col, "archive_") && next.Tables[table] != nil {
				next.Tables[table][col] = typ
			}
		}
	}
}

// prepareColumns runs under the publication lock on the transaction's private
// models. Include older archives in every receipt, including startup replay.
// Only a previously materialized result can authorize a physical rename.
func prepareColumns(previous Model, prior []byte, next Model, c *metadata.Catalog, expected string, confirmations []metadata.RetypeConfirmation) ([]ColumnRename, error) {
	if len(prior) == 0 {
		if len(confirmations) > 0 {
			return nil, fmt.Errorf("cannot retype a new installation")
		}
		return nil, nil
	}
	next.RetainArchivedColumns(previous)
	before, err := metadata.DecodeDefinitions(prior)
	if err != nil {
		return nil, err
	}
	approved := make(map[metadata.RetypeConfirmation]bool)
	for _, confirmation := range confirmations {
		if expected == "" || approved[confirmation] || !confirmation.Valid() {
			return nil, fmt.Errorf("invalid retype confirmation")
		}
		approved[confirmation] = true
	}
	var renames []ColumnRename
	for _, object := range sortedKeys(before.Objects) {
		table := ObjectTable(object)
		fields := before.Objects[object].Fields
		for _, key := range sortedKeys(fields) {
			f := fields[key]
			if string(f.Settings["materialized"]) != "true" {
				continue
			}
			calc, ok := c.Computation(object, key)
			if !ok || !calc.Stored || calc.SettingKind == metadata.FieldFormula {
				return nil, migrationRequired(object, fmt.Errorf("cannot discard stored computation"), "fields", key, "settings", "materialized")
			}
			col := AttributeColumn(key)
			from := storedKind(previous.Tables[table][col])
			if from == "" {
				return nil, fmt.Errorf("missing stored computation")
			}
			to := calc.Program.Result
			if before.FieldTypes[f.Type].Settings["calculation"].Kind == metadata.LookupCalculation {
				if err := checkStoredLookup(object, key, f, calc, from == to); err != nil {
					return nil, err
				}
			}
			if from == to {
				continue
			}
			required := metadata.RetypeConfirmation{Object: object, Field: key, From: from, To: to, Irreversible: true}
			if !approved[required] {
				reason := metadata.InvalidSetting("migration_required", map[string]any{"from": from, "to": to, "irreversible": true}, fmt.Errorf("stored result type changed"))
				return nil, metadata.AtObjectSource(object, metadata.AtSourcePath(metadata.SourcePointer("fields", key, "settings"), reason))
			}
			delete(approved, required)
			columns := []string{col}
			if calc.Mode != "sync" {
				columns = append(columns, SnapshotColumn(key))
			}
			for _, name := range columns {
				rename, err := archiveColumn(previous, next, table, name)
				if err != nil {
					return nil, err
				}
				renames = append(renames, rename)
			}
		}
	}
	if len(approved) != 0 {
		return nil, fmt.Errorf("unused retype confirmation")
	}
	return renames, nil
}

// The accepted SQL type is authoritative even when a compiler upgrade would
// infer a different result from the old source.
func storedKind(sqlType string) string {
	for kind, typ := range sqlTypes {
		if typ == sqlType {
			return kind
		}
	}
	return ""
}

func checkStoredLookup(object, key string, prior metadata.Field, next metadata.Computation, sameType bool) error {
	var old struct{ Path, Mode string }
	if err := json.Unmarshal(prior.Settings["calculation"], &old); err != nil {
		return err
	}
	if old.Mode == "" {
		old.Mode = "sync"
	}
	if old.Mode != next.Mode {
		return migrationRequired(object, fmt.Errorf("changing stored lookup mode requires a migration"), "fields", key, "settings", "calculation", "mode")
	}
	if old.Mode != "sync" && sameType && old.Path != next.Program.Root.Path {
		return migrationRequired(object, fmt.Errorf("changing a captured source requires a migration"), "fields", key, "settings", "calculation", "path")
	}
	return nil
}

// Model the rename before asking Plan to add the new column at the old key.
// Number archives by occurrence because a later edit can restore an old digest.
func archiveColumn(previous, next Model, table, name string) (ColumnRename, error) {
	typ := previous.Tables[table][name]
	if typ == "" {
		return ColumnRename{}, fmt.Errorf("missing stored calculation state")
	}
	for i := 1; ; i++ {
		archive := physical("archive_", name, strconv.Itoa(i))
		if next.Tables[table][archive] != "" {
			continue
		}
		previous.Tables[table][archive] = typ
		delete(previous.Tables[table], name)
		next.Tables[table][archive] = typ
		return ColumnRename{Table: table, From: name, To: archive}, nil
	}
}
