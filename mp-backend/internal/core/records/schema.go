package records

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
)

// RecordSchema is a read projection for a single principal. It cannot be
// submitted as an administrative definition. Action hints are upper bounds:
// row ownership, workflow and the proposed graph can narrow them further.
type RecordSchema struct {
	Pipelines     []PipelineDescription       `json:"pipelines,omitempty"`
	RelatedFields map[string]FieldDescription `json:"relatedFields,omitempty"`
	Validation    *ValidationProfile          `json:"validation,omitempty"`
	Indexes       *metadata.ObjectIndexes     `json:"indexes,omitempty"`
	Object        string                      `json:"object"`
	Revision      string                      `json:"revision"`
	TitleField    string                      `json:"titleField,omitempty"`
	TagField      string                      `json:"tagField,omitempty"`
	Fields        map[string]FieldDescription `json:"fields"`
	MaxHops       int                         `json:"maxHops"`
}
type PipelineDescription struct {
	Key      string   `json:"key"`
	Label    string   `json:"label"`
	Selector string   `json:"selector,omitempty"`
	Field    string   `json:"field"`
	Stages   []string `json:"stages"`
	Start    string   `json:"start"`
}

type FieldDescription struct {
	Document    *document.Schema             `json:"document,omitempty"`
	Type        string                       `json:"type"`
	Component   string                       `json:"component,omitempty"`
	Multiple    bool                         `json:"multiple"`
	Create      bool                         `json:"create"`
	Update      bool                         `json:"update"`
	Relation    string                       `json:"relation,omitempty"`
	Targets     []string                     `json:"targets,omitempty"`
	Attributes  []AttributeDescription       `json:"attributes"`
	Settings    map[string]json.RawMessage   `json:"settings,omitempty"`
	Rules       map[string][]json.RawMessage `json:"rules,omitempty"`
	OptionRules []OptionRuleDescription      `json:"optionRules,omitempty"`
	Program     *formula.Program             `json:"program,omitempty"`
}
type OptionRuleDescription struct {
	Conditions []json.RawMessage `json:"conditions"`
	OptionKeys []string          `json:"optionKeys"`
	Input      string            `json:"input,omitempty"`
}
type AttributeDescription struct {
	Key           string   `json:"key"`
	Role          string   `json:"role"`
	Kind          string   `json:"kind"`
	Sortable      bool     `json:"sortable"`
	Operators     []string `json:"operators,omitempty"`
	FilterTargets []string `json:"filterTargets,omitempty"`
}
type SchemaRepository interface {
	RecordSchema(context.Context, access.Principal, string, ...string) (RecordSchema, error)
}
