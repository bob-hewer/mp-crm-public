package schema

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

func (m Model) validateRetired() error {
	seen := map[metadata.PurgeTarget]bool{}
	for _, p := range m.Retired {
		table := m.Tables[ObjectTable(p.Object)]
		if !p.Valid() || seen[p] || p.Field == "" && table != nil || p.Field != "" && table[AttributeColumn(p.Field)] != "" {
			return fmt.Errorf("invalid reserved schema member")
		}
		seen[p] = true
	}
	return nil
}

// Physical and logical names are both reserved. A virtual replacement could
// otherwise reuse an old field name without recreating its original column.
func (m Model) CheckRetired(candidate []byte) error {
	if len(m.Retired) == 0 {
		return nil
	}
	d, err := metadata.DecodeDefinitions(candidate)
	if err != nil {
		return err
	}
	for _, p := range m.Retired {
		o, exists := d.Objects[p.Object]
		_, field := o.Fields[p.Field]
		if exists && (p.Field == "" || field) {
			issue := metadata.InvalidSetting("reserved_name", nil, metadata.ErrInvalidChange)
			if p.Field != "" {
				issue = metadata.AtSourcePath(metadata.SourcePointer("fields", p.Field), issue)
			}
			return metadata.AtObjectSource(p.Object, issue)
		}
	}
	return m.validateRetired()
}

// PreparePurge removes only the explicitly named archive from the migration's
// private baseline. The caller still runs the ordinary transition and physical
// plan, and must verify the archive is empty before executing restricted DDL.
func (m *Model) PreparePurge(prior, candidate []byte, p metadata.PurgeTarget) ([]byte, error) {
	if !p.Valid() || slices.Contains(m.Retired, p) || m.Stage != nil {
		return nil, metadata.ErrInvalidChange
	}
	before, err := metadata.DecodeDefinitions(prior)
	if err != nil {
		return nil, err
	}
	next, err := metadata.DecodeDefinitions(candidate)
	if err != nil {
		return nil, err
	}
	o := before.Objects[p.Object]
	table := ObjectTable(p.Object)
	if m.Tables[table] == nil {
		return nil, metadata.ErrInvalidChange
	}
	policy := "objects/" + p.Object
	if p.Field == "" {
		if !o.Archived() {
			return nil, metadata.ErrInvalidChange
		}
		for col := range m.Tables[table] {
			if strings.HasPrefix(col, "archive_") {
				return nil, fmt.Errorf("stored result archive remains")
			}
		}
		delete(before.Objects, p.Object)
		delete(before.Protection, policy)
		// An installation object's own policy disappears with its definition.
		before.ACLDigest = next.ACLDigest
		m.removeTable(table)
	} else {
		f := o.Fields[p.Field]
		ft := before.FieldTypes[f.Type]
		column := AttributeColumn(p.Field)
		if string(f.Settings["archived"]) != "true" || f.IsCredential() || f.Type == "uuid" || f.Type == "auto_number" ||
			ft.Collection || ft.Relation != "" || len(ft.Attributes) != 1 || ft.Attributes[0].Storage != "column" || ft.Attributes[0].Suffix != "" ||
			m.Tables[table][column] == "" || m.RequiredColumns(table)[column] || m.References[table][column] != "" {
			return nil, fmt.Errorf("only archived, independent scalar fields can be purged")
		}
		delete(o.Fields, p.Field)
		delete(before.Protection[policy].Fields, p.Field)
		delete(m.Tables[table], column)
	}
	normalized, err := json.Marshal(before)
	if err != nil {
		return nil, err
	}
	expected, err := json.Marshal(next)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(normalized, expected) {
		return nil, fmt.Errorf("purge cannot include other catalog changes")
	}
	m.Retired = append(m.Retired, p)
	return normalized, m.Validate()
}

func (m *Model) removeTable(table string) {
	delete(m.Tables, table)
	delete(m.References, table)
	delete(m.Required, table)
	delete(m.Unique, table)
	delete(m.Indexes, table)
	delete(m.Folded, table)
}
