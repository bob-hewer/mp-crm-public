package schema

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/records/identity"
)

// Stage tracks physical storage prepared for one unpublished revision. The
// active model, its logical digest and all its previous bindings stay intact.
type Stage struct {
	JobID   string        `json:"jobId"`
	Target  string        `json:"target"`
	Columns []StageColumn `json:"columns,omitempty"`
	Indexes []StageIndex  `json:"indexes,omitempty"`
}

type StageColumn struct {
	Table string `json:"table"`
	Name  string `json:"name"`
	Type  string `json:"type"`
}

func StageName(name string) string {
	return physical("pending_", name)
}

type StageIndex struct {
	Table   string   `json:"table"`
	Columns []string `json:"columns"`
	Folded  bool     `json:"folded,omitempty"`
}

// Expanded returns the physical shape the verifier must actually find. It
// never changes the receipt or permits arbitrary unregistered storage.
func (m Model) Expanded() (Model, error) {
	if m.Stage == nil {
		return m, nil
	}
	stage := m.Stage
	m.Stage = nil
	if err := m.Validate(); err != nil {
		return Model{}, err
	}
	if !identity.Valid(stage.JobID) || len(stage.Target) != 64 || strings.Trim(stage.Target, "0123456789abcdef") != "" {
		return Model{}, fmt.Errorf("invalid schema preparation identity")
	}
	m.Tables = maps.Clone(m.Tables)
	copied := map[string]bool{}
	for _, column := range stage.Columns {
		table, name := column.Table, column.Name
		if m.Tables[table] == nil || !identifier.MatchString(name) || !(strings.HasPrefix(name, "a_") || strings.HasPrefix(name, "snapshot_")) ||
			m.Tables[table][StageName(name)] != "" || !storageKinds[column.Type] {
			return Model{}, fmt.Errorf("invalid pending column")
		}
		if !copied[table] {
			copied[table] = true
			m.Tables[table] = maps.Clone(m.Tables[table])
		}
		m.Tables[table][StageName(name)] = column.Type
	}
	m.Indexes = maps.Clone(m.Indexes)
	m.Folded = maps.Clone(m.Folded)
	if m.Indexes == nil {
		m.Indexes = map[string][][]string{}
	}
	if m.Folded == nil {
		m.Folded = map[string][][]string{}
	}
	for _, index := range stage.Indexes {
		groups := m.Indexes
		if index.Folded {
			groups = m.Folded
		}
		groups[index.Table] = append(slices.Clone(groups[index.Table]), index.Columns)
	}
	return m, m.Validate()
}
