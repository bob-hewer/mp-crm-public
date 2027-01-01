package records

import (
	"context"
	"encoding/json"
	"regexp"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
)

var workflowName = regexp.MustCompile("^[a-z][A-Za-z0-9]{0,62}$")

func ValidWorkflowName(key string) bool { return workflowName.MatchString(key) }

type WorkflowBinding struct {
	Key   string `json:"key"`
	Phase string `json:"phase"`
}

// Each binding list represents one direction or one pipeline transition.
func ValidWorkflowBindings(bindings []WorkflowBinding) bool {
	if len(bindings) > 30 {
		return false
	}
	seen := map[string]bool{}
	for _, binding := range bindings {
		if !ValidWorkflowName(binding.Key) || seen[binding.Key] || binding.Phase != "before" && binding.Phase != "after" {
			return false
		}
		seen[binding.Key] = true
	}
	return true
}

// ColumnRules stores each direction independently. The editor can omit
// disabled properties on a patch without removing their saved definitions.
type ColumnRules struct {
	Required         json.RawMessage `json:"required,omitempty"`
	ExitRequired     json.RawMessage `json:"exitRequired,omitempty"`
	DisabledTargets  json.RawMessage `json:"disabledTargets,omitempty"`
	EntryAutomations json.RawMessage `json:"entryAutomations,omitempty"`
	ExitAutomations  json.RawMessage `json:"exitAutomations,omitempty"`
	Entry            json.RawMessage `json:"entry,omitempty"`
	Exit             json.RawMessage `json:"exit,omitempty"`
}

// KanbanCapabilities is the effective policy of the running installation.
// Manage is projected per browser session and never accepted in a command.
type KanbanCapabilities struct {
	EntryRequired    bool `json:"entryRequired"`
	ExitRequired     bool `json:"exitRequired"`
	Transitions      bool `json:"transitions"`
	EntryAutomations bool `json:"entryAutomations"`
	ExitAutomations  bool `json:"exitAutomations"`
	EntryConditions  bool `json:"entryConditions"`
	ExitConditions   bool `json:"exitConditions"`
	Manage           bool `json:"manage"`
}

func (p KanbanCapabilities) AnyEnabled() bool {
	return p.EntryRequired || p.ExitRequired || p.EntryConditions || p.ExitConditions || p.EntryAutomations || p.ExitAutomations || p.Transitions
}

func DefaultKanban() KanbanCapabilities {
	return KanbanCapabilities{EntryConditions: true, EntryRequired: true, EntryAutomations: true}
}

// WorkflowFields supplements the card schema only in a graph editor.
type WorkflowFields struct {
	Revision string                      `json:"revision"`
	Add      bool                        `json:"add"`
	Fields   map[string]FieldDescription `json:"fields"`
}

// RecordSchema is a read projection for a single principal. It cannot be
// submitted as an administrative definition. Action hints are upper bounds:
// row ownership, workflow and the proposed graph can narrow them further.
type RecordSchema struct {
	Kanban           *KanbanCapabilities         `json:"kanban,omitempty"`
	TaskFieldScopes  map[string]string           `json:"taskFieldScopes,omitempty"`
	Schedule         map[string]string           `json:"schedule,omitempty"`
	Pipelines        []PipelineDescription       `json:"pipelines,omitempty"`
	Views            *ViewDefaults               `json:"views,omitempty"`
	RelatedFields    map[string]FieldDescription `json:"relatedFields,omitempty"`
	Validation       *ValidationProfile          `json:"validation,omitempty"`
	Indexes          *metadata.ObjectIndexes     `json:"indexes,omitempty"`
	Object           string                      `json:"object"`
	Revision         string                      `json:"revision"`
	TitleField       string                      `json:"titleField,omitempty"`
	TagField         string                      `json:"tagField,omitempty"`
	DescriptionField string                      `json:"descriptionField,omitempty"`
	AssigneeField    string                      `json:"assigneeField,omitempty"`
	ObserveView      bool                        `json:"observeView,omitempty"`
	Fields           map[string]FieldDescription `json:"fields"`
	MaxHops          int                         `json:"maxHops"`
}

// ViewDefaults contains browser presentation settings for the readable fields
// of this object. A missing switch keeps automatic view discovery.
type ViewDefaults struct {
	HistoryEnabled        *bool    `json:"historyEnabled,omitempty"`
	PriorityEnabled       *bool    `json:"priorityEnabled,omitempty"`
	PriorityField         string   `json:"priorityField,omitempty"`
	CalendarEnabled       *bool    `json:"calendarEnabled,omitempty"`
	ScheduleStartField    string   `json:"scheduleStartField,omitempty"`
	ScheduleEndField      string   `json:"scheduleEndField,omitempty"`
	ScheduleDurationField string   `json:"scheduleDurationField,omitempty"`
	ScheduleAllDayField   string   `json:"scheduleAllDayField,omitempty"`
	KanbanEnabled         *bool    `json:"kanbanEnabled,omitempty"`
	KanbanField           string   `json:"kanbanField,omitempty"`
	KanbanColorColumns    *bool    `json:"kanbanColorColumns,omitempty"`
	KanbanCreateInOptions []string `json:"kanbanCreateInOptions,omitempty"`
	KanbanTotalField      string   `json:"kanbanTotalField,omitempty"`
	KanbanTotalOperation  string   `json:"kanbanTotalOperation,omitempty"`
}

type PipelineDescription struct {
	Key           string   `json:"key"`
	Label         string   `json:"label"`
	Selector      string   `json:"selector,omitempty"`
	Field         string   `json:"field"`
	Stages        []string `json:"stages"`
	Start         string   `json:"start"`
	Success       string   `json:"success"`
	Failure       string   `json:"failure,omitempty"`
	StartActions  []string `json:"startActions,omitempty"`
	CompleteLabel string   `json:"completeLabel,omitempty"`
	CancelLabel   string   `json:"cancelLabel,omitempty"`
}

type FieldDescription struct {
	ComponentOnly       bool                         `json:"componentOnly,omitempty"`
	Document            *document.Schema             `json:"document,omitempty"`
	Type                string                       `json:"type"`
	Component           string                       `json:"component,omitempty"`
	Multiple            bool                         `json:"multiple"`
	Create              bool                         `json:"create"`
	Update              bool                         `json:"update"`
	Relation            string                       `json:"relation,omitempty"`
	Targets             []string                     `json:"targets,omitempty"`
	CreateTargets       []string                     `json:"createTargets,omitzero"`
	PreviewRules        bool                         `json:"previewRules,omitempty"`
	ConditionalCreation bool                         `json:"conditionalCreation,omitempty"`
	EditCreation        bool                         `json:"allowCreateEditable,omitempty"`
	InverseField        string                       `json:"inverseField,omitempty"`
	Attributes          []AttributeDescription       `json:"attributes"`
	Settings            map[string]json.RawMessage   `json:"settings,omitempty"`
	Rules               map[string][]json.RawMessage `json:"rules,omitempty"`
	OptionRules         []OptionRuleDescription      `json:"optionRules,omitempty"`
	Calculated          bool                         `json:"calculated,omitempty"`
	Program             *formula.Program             `json:"program,omitempty"`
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
