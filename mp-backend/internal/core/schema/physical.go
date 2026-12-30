package schema

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

// PublicationTable and the index prefix are reserved physical names.
const PublicationTable = "publication_state"
const indexPrefix = "mpcrm_idx_"

// Model describes only metadata-owned storage. Each table implicitly has an id UUID primary key.
type Model struct {
	Retired    []metadata.PurgeTarget       `json:"retired,omitempty"`
	Stage      *Stage                       `json:"stage,omitempty"`
	Version    int                          `json:"version,omitempty"`
	Indexes    map[string][][]string        `json:"indexes,omitempty"`
	Folded     map[string][][]string        `json:"folded,omitempty"`
	Tables     map[string]map[string]string `json:"tables"`
	References map[string]map[string]string `json:"references,omitempty"`
	Required   map[string][]string          `json:"required,omitempty"`
	Unique     map[string][][]string        `json:"unique,omitempty"`
}

// RelationIndexVersion tracks the physical projection independently of the
// metadata definition digest. Old receipts have an implicit version of zero.
const RelationIndexVersion = 1

// ActiveUniqueVersion keeps object keys only while their row is active.
// The physical definition carries the marker so this rule can be verified
// from a receipt before loading the candidate metadata.
const ActiveUniqueVersion = 2

// FieldIndexVersion adds configured lookups and case-insensitive text keys.
// A receipt describes columns only. SQL expressions are server-owned.
const FieldIndexVersion = 3

// RelationOrderVersion adds nullable positions to existing FKs and edges.
const RelationOrderVersion = 4

func (m Model) ActiveKeys(table string) bool {
	return m.Version >= ActiveUniqueVersion && m.Tables[table][TrashColumn] == "boolean"
}

var identifier = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)

// Physical storage kinds are the targets of the field projection.
var storageKinds = func() map[string]bool {
	kinds := map[string]bool{}
	for _, kind := range sqlTypes {
		kinds[kind] = true
	}
	return kinds
}()

func sortedKeys[V any](m map[string]V) []string { return slices.Sorted(maps.Keys(m)) }

// IndexName is the stable identifier of a primary, unique or lookup index.
// Keys and field diagnostics must agree with the names used during creation.
func IndexName(table, kind string, columns ...string) string {
	sum := sha256.Sum256([]byte(table + ":" + kind + ":" + strings.Join(columns, ",")))
	return indexPrefix + hex.EncodeToString(sum[:24])
}

// Validate checks the storage vocabulary and the consistency of all constraints.
func (m Model) Validate() error {
	if m.Stage != nil {
		_, err := m.Expanded()
		return err
	}
	if err := m.validateRetired(); err != nil {
		return err
	}
	if m.Version < 0 || m.Version > RelationOrderVersion || m.Version < FieldIndexVersion && len(m.Folded) > 0 || m.Version == 0 && len(m.Indexes) != 0 {
		return fmt.Errorf("unsupported metadata storage version %d or index specification", m.Version)
	}
	if m.Tables == nil {
		return fmt.Errorf("metadata storage model has no table map")
	}
	for _, table := range sortedKeys(m.Tables) {
		if !identifier.MatchString(table) || table == PublicationTable || strings.HasPrefix(table, indexPrefix) {
			return fmt.Errorf("invalid metadata table %q", table)
		}
		if m.Tables[table] == nil {
			return fmt.Errorf("missing column map for %s", table)
		}
		if m.Version >= ActiveUniqueVersion {
			required := usesTrashColumn(table)
			_, present := m.Tables[table][TrashColumn]
			if present != required || present && (!m.ActiveKeys(table) || slices.Contains(m.Required[table], TrashColumn)) {
				return fmt.Errorf("invalid trash marker on %s", table)
			}
		}
		for _, col := range sortedKeys(m.Tables[table]) {
			switch col {
			case "id", "ctid", "xmin", "xmax", "cmin", "cmax", "tableoid":
				return fmt.Errorf("reserved column %s.%s", table, col)
			}
			if !identifier.MatchString(col) || !storageKinds[m.Tables[table][col]] {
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
	for _, byTable := range []map[string][][]string{m.Unique, m.Indexes, m.Folded} {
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
	for table, groups := range m.Folded {
		for _, cols := range groups {
			if len(cols) != 1 || m.Tables[table][cols[0]] != "text" || !strings.HasPrefix(cols[0], "a_") {
				return fmt.Errorf("invalid folded text index on %s", table)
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

// RequiredColumns and UniqueKeys return independent sets for a table's verifier.
func (m Model) RequiredColumns(table string) map[string]bool { return requiredSet(m.Required[table]) }
func (m Model) UniqueKeys(table string) map[string]bool      { return uniqueGroups(m.Unique[table]) }

// encoding/json also accepts case-insensitive struct keys and decodes null to a
// nil map. Receipts must use exactly the vocabulary written by this migrator.
func DecodeModel(data []byte) (Model, error) {
	var model Model
	var members map[string]json.RawMessage
	if err := json.Unmarshal(data, &members); err != nil {
		return model, err
	}
	fields := map[string]any{"version": &model.Version, "indexes": &model.Indexes, "folded": &model.Folded, "tables": &model.Tables, "references": &model.References, "required": &model.Required, "unique": &model.Unique}
	fields["stage"] = &model.Stage
	fields["retired"] = &model.Retired
	for _, key := range sortedKeys(members) {
		destination, ok := fields[key]
		if !ok {
			return model, fmt.Errorf("unknown storage property %q", key)
		}
		if bytes.Equal(members[key], []byte("null")) {
			return model, fmt.Errorf("null storage property %q", key)
		}
		if err := json.Unmarshal(members[key], destination); err != nil {
			return model, err
		}
	}
	return model, model.Validate()
}

// A compiler upgrade with identical effective definitions can only relax
// physical requiredness, introduce lookup indexes and add trash markers.
// Every table, business column, reference and unique key must still match
// the accepted physical model.
func CompatibleProjectionUpgrade(before, after Model) bool {
	if before.Version < ActiveUniqueVersion && after.Version >= ActiveUniqueVersion {
		before.Tables = maps.Clone(before.Tables)
		for table, cols := range before.Tables {
			if after.ActiveKeys(table) {
				before.Tables[table] = maps.Clone(cols)
				before.Tables[table][TrashColumn] = "boolean"
			}
		}
	}
	if before.Version >= RelationIndexVersion {
		// Only projection zero allowed relaxing existing NOT NULL constraints.
		// Existing lookup keys must survive the transition to partial uniqueness.
		for table, cols := range before.Required {
			if !slices.Equal(cols, after.Required[table]) {
				return false
			}
		}
		for table, indexes := range before.Indexes {
			if len(keyChanges(indexes, after.Indexes[table]).Drop) > 0 {
				return false
			}
		}
	}
	for table, cols := range after.Required {
		old := requiredSet(before.Required[table])
		for _, col := range cols {
			if !old[col] {
				return false
			}
		}
	}
	if before.Version < RelationOrderVersion && after.Version >= RelationOrderVersion {
		before.Tables = maps.Clone(before.Tables)
		for table, cols := range before.Tables {
			before.Tables[table] = maps.Clone(cols)
			for name, typ := range after.Tables[table] {
				edge := strings.HasPrefix(table, "rel_") && (name == "source_position" || name == "target_position")
				inverse := strings.HasPrefix(table, "obj_") && strings.HasPrefix(name, "position_")
				if (edge || inverse) && typ == "bigint" && cols[name] == "" {
					before.Tables[table][name] = typ
				}
			}
		}
	}
	if before.Version < FieldIndexVersion && after.Version >= FieldIndexVersion {
		before.Folded = after.Folded
	}
	before.Version, before.Required, before.Indexes = after.Version, after.Required, after.Indexes
	a, _ := json.Marshal(before)
	b, _ := json.Marshal(after)
	return bytes.Equal(a, b)
}
