// Package workflows defines versioned processes and the inputs visible to their callers.
package workflows

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/records"
)

const (
	Group         = "workflows"
	JobKind       = "workflow_step"
	ScheduleKind  = "workflow_occurrence"
	MaxDepth      = 8
	MaxNodes      = 64
	MaxIterations = 200
	MaxBranches   = 8
	MaxBytes      = 1 << 20
)

func ValidName(key string) bool { return records.ValidWorkflowName(key) }

type Parameter struct {
	Kind      string     `json:"kind"`
	Component string     `json:"component,omitempty"`
	Required  bool       `json:"required,omitempty"`
	Label     string     `json:"label,omitempty"`
	Columns   Parameters `json:"columns,omitempty"`
	Options   []string   `json:"options,omitempty"`
	Target    string     `json:"target,omitempty"`
}

// Presentation is frozen with the definition. It does not participate in
// binding, placement checks or choosing the branch of an approval.
type Button struct {
	Placement string `json:"placement,omitempty"`
	Label     string `json:"label,omitempty"`
	Icon      string `json:"icon,omitempty"`
	Color     string `json:"color,omitempty"`
	Variant   string `json:"variant,omitempty"`
	HideIcon  bool   `json:"hideIcon,omitempty"`
	IconOnly  bool   `json:"iconOnly,omitempty"`
	Position  int    `json:"position,omitempty"`
}

type Task struct {
	Fields      *Bindings `json:"fields,omitempty"`
	Template    bool      `json:"template,omitempty"`
	Title       string    `json:"title,omitempty"`
	Description string    `json:"description,omitempty"`
	Approve     string    `json:"approve,omitempty"`
	Reject      string    `json:"reject,omitempty"`
	Decision    string    `json:"decision,omitempty"`
}

type Parameters map[string]Parameter

// DraftInput preserves an incomplete editor value without interpreting it as
// a runtime string. It is never a valid operand during publication.
type DraftInput struct {
	Kind   string `json:"kind"`
	Source string `json:"source"`
}
type Binding struct {
	Draft      *DraftInput     `json:"draft,omitempty"`
	Ref        string          `json:"ref,omitempty"`
	Literal    json.RawMessage `json:"literal,omitempty"`
	Expression string          `json:"expression,omitempty"`
}

type Bindings map[string]Binding

// TaskSource expresses preconditions on the current placement of a task.
// The desired placement belongs to the ordinary versioned record values.
type TaskSource struct {
	ListID    Binding `json:"listId,omitzero"`
	BoardID   Binding `json:"boardId,omitzero"`
	CRMObject string  `json:"crmObject,omitempty"`
}

type Command struct {
	Op              string      `json:"op"`
	Object          string      `json:"object"`
	ID              Binding     `json:"id,omitempty,omitzero"`
	Version         Binding     `json:"version,omitempty,omitzero"`
	Values          Bindings    `json:"values,omitempty"`
	To              string      `json:"to,omitempty"`
	Field           string      `json:"field,omitempty"`
	TargetObject    string      `json:"targetObject,omitempty"`
	TargetID        Binding     `json:"targetId,omitempty,omitzero"`
	TaskSource      *TaskSource `json:"taskSource,omitempty"`
	MoveResponsible *Binding    `json:"moveResponsible,omitempty"`
}

func (cmd Command) MovesTask() bool {
	if cmd.Object != "Task" || cmd.Op != "update" {
		return false
	}
	_, board := cmd.Values["boardId"]
	_, list := cmd.Values["listId"]
	_, typ := cmd.Values["taskTypeId"]
	_, status := cmd.Values["status"]
	_, stage := cmd.Values["stageId"]
	return board || list || typ || status || stage
}

type Position struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type Graph struct {
	Start string          `json:"start"`
	Nodes map[string]Node `json:"nodes"`
}

type Node struct {
	Kind        string       `json:"kind"`
	Label       string       `json:"label,omitempty"`
	Position    *Position    `json:"position,omitempty"`
	Branches    []Graph      `json:"branches,omitempty"`
	Body        *Graph       `json:"body,omitempty"`
	Result      Binding      `json:"result,omitzero"`
	Query       *ReadQuery   `json:"query,omitempty"`
	Condition   *Condition   `json:"condition,omitempty"`
	Next        string       `json:"next,omitempty"`
	Else        string       `json:"else,omitempty"`
	Commands    []Command    `json:"commands,omitempty"`
	Object      string       `json:"object,omitempty"`
	ID          Binding      `json:"id,omitzero"`
	Fields      []string     `json:"fields,omitempty"`
	Test        Binding      `json:"test,omitzero"`
	Process     string       `json:"process,omitempty"`
	Mode        string       `json:"mode,omitempty"`
	Delivery    string       `json:"delivery,omitempty"`
	Items       Binding      `json:"items,omitzero"`
	Limit       int          `json:"limit,omitempty"`
	With        Bindings     `json:"with,omitempty"`
	Destination string       `json:"destination,omitempty"`
	HTTP        *HTTPOptions `json:"http,omitempty"`
	Seconds     int          `json:"seconds,omitempty"`
	Assignee    Binding      `json:"assignee,omitzero"`
	Form        Parameters   `json:"form,omitempty"`
	Task        Task         `json:"task,omitzero"`
}

type EventCondition struct {
	Events       []string        `json:"events,omitempty"`
	Fields       []string        `json:"fields,omitempty"`
	FieldMode    string          `json:"fieldMode,omitempty"`
	Filter       json.RawMessage `json:"filter,omitempty"`
	BeforeFilter json.RawMessage `json:"beforeFilter,omitempty"`
	RelationKey  string          `json:"relationKey,omitempty"`
	TargetKey    string          `json:"targetKey,omitempty"`
}

// The embedded condition is the original single-condition wire format.
type Trigger struct {
	EventCondition
	Conditions      []EventCondition `json:"conditions,omitempty"`
	DateField       string           `json:"dateField,omitempty"`
	OffsetSeconds   int              `json:"offsetSeconds,omitempty"`
	StartAt         string           `json:"startAt,omitempty"`
	IntervalSeconds int              `json:"intervalSeconds,omitempty"`
	Cron            string           `json:"cron,omitempty"`
	Zone            string           `json:"zone,omitempty"`
	Pipeline        bool             `json:"pipeline,omitempty"`
	// An incoming hook is bound to one API identity across rotations.
	WebhookKey string `json:"webhookKey,omitempty"`
}

type Definition struct {
	DraftTrigger     string          `json:"draftTrigger,omitempty"`
	ActionKey        string          `json:"actionKey,omitempty"`
	Label            string          `json:"label"`
	Object           string          `json:"object"`
	Scope            string          `json:"scope"`
	Placements       []string        `json:"placements,omitempty"`
	Button           Button          `json:"button,omitzero"`
	Parameters       Parameters      `json:"parameters,omitempty"`
	Trigger          Trigger         `json:"trigger,omitzero"`
	TriggerPosition  *Position       `json:"triggerPosition,omitempty"`
	Start            string          `json:"start"`
	Nodes            map[string]Node `json:"nodes"`
	SuppressTriggers bool            `json:"suppressTriggers,omitempty"`
	Compensation     string          `json:"compensation,omitempty"`
}

// PublishedInputs describes the contract available to a caller when a newer
// working copy exists. It never contains executable steps.
type PublishedInputs struct {
	Label      string     `json:"label"`
	Scope      string     `json:"scope"`
	Parameters Parameters `json:"parameters,omitempty"`
}

type Draft struct {
	Versions                  []int64 `json:"versions,omitempty"`
	WorkingVersion            int64   `json:"workingVersion"`
	ActiveVersion             int64   `json:"activeVersion"`
	PreviousFunctionalVersion int64   `json:"previousFunctionalVersion,omitempty"`
	// Save precondition. Older clients submit only the draft revision.
	ExpectedPublished *int64            `json:"-"`
	IntegrationLabels map[string]string `json:"integrationLabels,omitempty"`
	PublishedInputs   *PublishedInputs  `json:"publishedInputs,omitempty"`
	Revision          int64             `json:"revision"`
	Published         int64             `json:"published"`
	Definition        Definition        `json:"definition"`
	PublishedWebhook  bool              `json:"publishedWebhook,omitempty"`
	PreviousVersion   int64             `json:"previousVersion,omitempty"`
	PreviousWebhook   bool              `json:"previousWebhook,omitempty"`
	PublishedAction   bool              `json:"publishedAction,omitempty"`
}

// Publication uses the same optimistic preconditions as a draft update.
// ResumeVersion selects an earlier checked graph instead of the draft.
type Publication struct {
	FromVersion       int64
	Definition        *Definition
	Revision          int64
	ExpectedPublished *int64
	ResumeVersion     int64
	Active            bool
}

// Plan is the immutable runtime representation. Node keys are globally
// unique so every continuation and inbox lookup can address a step directly.
// The return kind is inferred at publication, never supplied by a client.
type Plan struct {
	Definition
	ResultKind string `json:"resultKind,omitempty"`
	Inline     bool   `json:"inline,omitempty"`
}

type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

type InboxQuery struct {
	ID     string
	Cursor string
	Limit  int
}

type DraftSummary struct {
	WorkingVersion            int64    `json:"workingVersion"`
	ActiveVersion             int64    `json:"activeVersion"`
	PreviousFunctionalVersion int64    `json:"previousFunctionalVersion,omitempty"`
	BeforeSave                bool     `json:"beforeSave,omitempty"`
	Key                       string   `json:"key"`
	Label                     string   `json:"label"`
	Object                    string   `json:"object"`
	Revision                  int64    `json:"revision"`
	Published                 int64    `json:"published"`
	PublishedLabel            string   `json:"publishedLabel,omitempty"`
	PublishedObject           string   `json:"publishedObject,omitempty"`
	Pipeline                  bool     `json:"pipeline,omitempty"`
	Scope                     string   `json:"scope,omitempty"`
	Placements                []string `json:"placements,omitempty"`
	Button                    Button   `json:"button,omitzero"`
	PublishedScope            string   `json:"publishedScope,omitempty"`
	Webhook                   bool     `json:"webhook,omitempty"`
	PublishedWebhook          bool     `json:"publishedWebhook,omitempty"`
	Combined                  bool     `json:"combined,omitempty"`
	PreviousVersion           int64    `json:"previousVersion,omitempty"`
	PreviousWebhook           bool     `json:"previousWebhook,omitempty"`
	HasPublishedInputs        bool     `json:"hasPublishedInputs,omitempty"`
	ActionKey                 string   `json:"actionKey,omitempty"`
	PublishedAction           bool     `json:"publishedAction,omitempty"`
	PreviousAction            bool     `json:"previousAction,omitempty"`
}

// AssignmentSummary exposes the pending step without the assignee's task,
// form, source record or answer values.
type AssignmentSummary struct {
	ID            string `json:"id"`
	Process       string `json:"process"`
	Version       int64  `json:"version"`
	Node          string `json:"node"`
	ProcessLabel  string `json:"processLabel"`
	NodeLabel     string `json:"nodeLabel,omitempty"`
	NodeKind      string `json:"nodeKind"`
	AssigneeLabel string `json:"assigneeLabel,omitempty"`
}

type RunSummary struct {
	ID           string    `json:"id"`
	Process      string    `json:"process"`
	Version      int64     `json:"version"`
	Status       string    `json:"status"`
	Node         string    `json:"node"`
	CreatedAt    time.Time `json:"createdAt"`
	ProcessLabel string    `json:"processLabel,omitempty"`
	NodeLabel    string    `json:"nodeLabel,omitempty"`
	NodeKind     string    `json:"nodeKind,omitempty"`
	ActorLabel   string    `json:"actorLabel,omitempty"`
}

type Action struct {
	Disabled   bool       `json:"disabled,omitempty"`
	Outgoing   bool       `json:"outgoing,omitempty"`
	Key        string     `json:"key"`
	Label      string     `json:"label"`
	Version    int64      `json:"version"`
	Object     string     `json:"object"`
	Scope      string     `json:"scope"`
	Parameters Parameters `json:"parameters,omitempty"`
	Placements []string   `json:"placements,omitempty"`
	Button     Button     `json:"button,omitzero"`
	Inline     bool       `json:"inline,omitempty"`
}

type Input struct {
	InputBindings Bindings       `json:"inputBindings,omitempty"`
	ID            string         `json:"id,omitempty"`
	IDs           []string       `json:"ids,omitempty"`
	Values        map[string]any `json:"values,omitempty"`
}

type ActionLaunch struct {
	ID       string `json:"id"`
	Version  int64  `json:"version"`
	Outgoing bool   `json:"outgoing,omitempty"`
	Inline   bool   `json:"inline,omitempty"`
}

type Receipt struct {
	Inline   bool            `json:"inline,omitempty"`
	ID       string          `json:"id,omitempty"`
	Version  int64           `json:"version"`
	Launches *[]ActionLaunch `json:"launches,omitempty"`
}

type Entry struct {
	Diagnostic *diagnostics.Event `json:"diagnostic,omitempty"`
	Node       string             `json:"node"`
	NodeLabel  string             `json:"nodeLabel,omitempty"`
	NodeKind   string             `json:"nodeKind,omitempty"`
	Iteration  int                `json:"iteration"`
	Status     string             `json:"status"`
	Child      string             `json:"child,omitempty"`
	Delivery   string             `json:"delivery,omitempty"`
	At         time.Time          `json:"at"`
}

// A waiting task move requests exactly one missing input. An omitted board
// denotes the backlog, where only board-independent task types are valid.
type TaskMoveForm struct {
	Field   string `json:"field"`
	BoardID string `json:"boardId,omitempty"`
}

type Run struct {
	WaitRevision int64         `json:"waitRevision,omitempty"`
	Root         string        `json:"root,omitempty"`
	Object       string        `json:"object"`
	RecordID     string        `json:"recordId,omitempty"`
	ID           string        `json:"id"`
	Process      string        `json:"process"`
	ProcessLabel string        `json:"processLabel,omitempty"`
	NodeLabel    string        `json:"nodeLabel,omitempty"`
	NodeKind     string        `json:"nodeKind,omitempty"`
	RecordLabel  string        `json:"recordLabel,omitempty"`
	ActorLabel   string        `json:"actorLabel,omitempty"`
	CanControl   bool          `json:"canControl,omitempty"`
	Version      int64         `json:"version"`
	Status       string        `json:"status"`
	Node         string        `json:"node"`
	Parent       string        `json:"parent,omitempty"`
	Cause        string        `json:"cause,omitempty"`
	TaskID       string        `json:"taskId,omitempty"`
	Assignee     string        `json:"assignee,omitempty"`
	Form         Parameters    `json:"form,omitempty"`
	TaskMove     *TaskMoveForm `json:"taskMove,omitempty"`
	Approval     bool          `json:"approval,omitempty"`
	Delivery     string        `json:"delivery,omitempty"`
	Task         Task          `json:"task,omitzero"`
	WakeAt       *time.Time    `json:"wakeAt,omitempty"`
	History      []Entry       `json:"history"`
	Result       any           `json:"result,omitempty"`
}

type Answer struct {
	WaitRevision int64          `json:"waitRevision,omitempty"`
	Node         string         `json:"node"`
	Values       map[string]any `json:"values"`
}

type Issue struct {
	// Keep the legacy first-issue shape. Detailed reasons belong to the event.
	Code       string         `json:"-"`
	Params     map[string]any `json:"-"`
	Row        int            `json:"-"`
	Column     string         `json:"-"`
	Label      string         `json:"-"`
	Additional int            `json:"-"`
	Node       string         `json:"node,omitempty"`
	Input      string         `json:"input"`
}

func (i *Issue) Error() string { return fmt.Sprintf("invalid workflow input %s.%s", i.Node, i.Input) }
func (i *Issue) Unwrap() error { return records.ErrInvalid }

type Repository interface {
	DeleteWorkflow(context.Context, access.Principal, string, int64, int64) error
	WorkflowHTTPOrigins(context.Context, access.Principal) ([]string, error)
	ObserveRecord(context.Context, access.Principal, records.Ref, string) error
	WorkflowDrafts(context.Context, access.Principal, string, int) (Page[DraftSummary], error)
	WorkflowRuns(context.Context, access.Principal, string, string, int) (Page[RunSummary], error)
	WorkflowVersion(context.Context, access.Principal, string, int64) (Draft, error)
	WorkflowDraft(context.Context, access.Principal, string) (Draft, error)
	SaveWorkflow(context.Context, access.Principal, string, Draft) (Draft, error)
	SetWorkflowPublication(context.Context, access.Principal, string, Publication) (Draft, error)
	ManagedActions(context.Context, access.Principal, string, int) (Page[ManagedAction], error)
	ManagedAction(context.Context, access.Principal, string) (ManagedAction, error)
	SaveAction(context.Context, access.Principal, string, ActionEdit) (ManagedAction, error)
	WorkflowActions(context.Context, access.Principal) ([]Action, error)
	StartWorkflow(context.Context, access.Principal, string, string, Input, string) (Receipt, error)
	WorkflowRun(context.Context, access.Principal, string) (Run, error)
	CancelWorkflowTask(context.Context, access.Principal, string, int64) error
	RespondWorkflow(context.Context, access.Principal, string, string, Answer) error
	WorkflowMonitor(context.Context, access.Principal, string, int) (Page[AssignmentSummary], error)
	WorkflowAssignments(context.Context, access.Principal, InboxQuery) (Page[Run], error)
}

type Transport interface {
	CheckDestination(context.Context, access.Principal, string) error
	SendWorkflow(context.Context, access.Principal, string, string, HTTPPayload) error
}

// Report uses the audited status only. Runtime frames can contain private inputs.
func (e *Entry) Report(run string, sequence int64) {
	e.Diagnostic = nil
	switch e.Status {
	case "denied", "conflict", "unknown", "failed", "invalid", "unavailable", "httpBatchChanged", "httpRecordTooLarge":
		e.Diagnostic = diagnostics.Attempt("workflow", run, sequence, e.Status)
		e.Diagnostic.Reasons[0].Target.Path = []string{e.Node}
	}
}
