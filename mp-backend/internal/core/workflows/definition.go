// Package workflows defines versioned processes and the inputs visible to their callers.
package workflows

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

const (
	Group         = "workflows"
	JobKind       = "workflow_step"
	ScheduleKind  = "workflow_occurrence"
	MaxDepth      = 8
	MaxNodes      = 64
	MaxIterations = 200
	MaxBytes      = 1 << 20
)

var name = regexp.MustCompile("^[a-z][A-Za-z0-9]{0,62}$")

func ValidName(key string) bool { return name.MatchString(key) }

type Parameter struct {
	Kind     string `json:"kind"`
	Required bool   `json:"required,omitempty"`
	Label    string `json:"label,omitempty"`
}

// Presentation is frozen with the definition. It does not participate in
// binding, placement checks or choosing the branch of an approval.
type Button struct {
	Label    string `json:"label,omitempty"`
	Icon     string `json:"icon,omitempty"`
	Color    string `json:"color,omitempty"`
	Variant  string `json:"variant,omitempty"`
	IconOnly bool   `json:"iconOnly,omitempty"`
	Position int    `json:"position,omitempty"`
}

type Task struct {
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Approve     string `json:"approve,omitempty"`
	Reject      string `json:"reject,omitempty"`
}

type Parameters map[string]Parameter
type Binding struct {
	Ref        string          `json:"ref,omitempty"`
	Literal    json.RawMessage `json:"literal,omitempty"`
	Expression string          `json:"expression,omitempty"`
}

type Bindings map[string]Binding
type Command struct {
	Op           string   `json:"op"`
	Object       string   `json:"object"`
	ID           Binding  `json:"id,omitempty,omitzero"`
	Version      Binding  `json:"version,omitempty,omitzero"`
	Values       Bindings `json:"values,omitempty"`
	To           string   `json:"to,omitempty"`
	Field        string   `json:"field,omitempty"`
	TargetObject string   `json:"targetObject,omitempty"`
	TargetID     Binding  `json:"targetId,omitempty,omitzero"`
}

type Node struct {
	Kind        string     `json:"kind"`
	Next        string     `json:"next,omitempty"`
	Else        string     `json:"else,omitempty"`
	Commands    []Command  `json:"commands,omitempty"`
	Object      string     `json:"object,omitempty"`
	ID          Binding    `json:"id,omitzero"`
	Fields      []string   `json:"fields,omitempty"`
	Test        Binding    `json:"test,omitzero"`
	Process     string     `json:"process,omitempty"`
	Items       Binding    `json:"items,omitzero"`
	Limit       int        `json:"limit,omitempty"`
	With        Bindings   `json:"with,omitempty"`
	Destination string     `json:"destination,omitempty"`
	Seconds     int        `json:"seconds,omitempty"`
	Assignee    Binding    `json:"assignee,omitzero"`
	Form        Parameters `json:"form,omitempty"`
	Task        Task       `json:"task,omitzero"`
}

type Trigger struct {
	Events    []string `json:"events,omitempty"`
	DateField string   `json:"dateField,omitempty"`
	Cron      string   `json:"cron,omitempty"`
	Zone      string   `json:"zone,omitempty"`
	Pipeline  bool     `json:"pipeline,omitempty"`
	// An incoming hook is bound to one API identity across rotations.
	WebhookKey string `json:"webhookKey,omitempty"`
}

type Definition struct {
	Label            string          `json:"label"`
	Object           string          `json:"object"`
	Scope            string          `json:"scope"`
	Placements       []string        `json:"placements,omitempty"`
	Button           Button          `json:"button,omitzero"`
	Parameters       Parameters      `json:"parameters,omitempty"`
	Trigger          Trigger         `json:"trigger,omitzero"`
	Start            string          `json:"start"`
	Nodes            map[string]Node `json:"nodes"`
	SuppressTriggers bool            `json:"suppressTriggers,omitempty"`
	Compensation     string          `json:"compensation,omitempty"`
}

type Draft struct {
	Revision         int64      `json:"revision"`
	Published        int64      `json:"published"`
	Definition       Definition `json:"definition"`
	PublishedWebhook bool       `json:"publishedWebhook,omitempty"`
}

type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

type DraftSummary struct {
	Key              string   `json:"key"`
	Label            string   `json:"label"`
	Object           string   `json:"object"`
	Revision         int64    `json:"revision"`
	Published        int64    `json:"published"`
	PublishedLabel   string   `json:"publishedLabel,omitempty"`
	PublishedObject  string   `json:"publishedObject,omitempty"`
	Pipeline         bool     `json:"pipeline,omitempty"`
	Scope            string   `json:"scope,omitempty"`
	Placements       []string `json:"placements,omitempty"`
	Button           Button   `json:"button,omitzero"`
	PublishedScope   string   `json:"publishedScope,omitempty"`
	Webhook          bool     `json:"webhook,omitempty"`
	PublishedWebhook bool     `json:"publishedWebhook,omitempty"`
	Combined         bool     `json:"combined,omitempty"`
}

type RunSummary struct {
	ID        string    `json:"id"`
	Process   string    `json:"process"`
	Version   int64     `json:"version"`
	Status    string    `json:"status"`
	Node      string    `json:"node"`
	CreatedAt time.Time `json:"createdAt"`
}

type Action struct {
	Key        string     `json:"key"`
	Label      string     `json:"label"`
	Version    int64      `json:"version"`
	Object     string     `json:"object"`
	Scope      string     `json:"scope"`
	Parameters Parameters `json:"parameters,omitempty"`
	Placements []string   `json:"placements,omitempty"`
	Button     Button     `json:"button,omitzero"`
}

type Input struct {
	ID     string         `json:"id,omitempty"`
	IDs    []string       `json:"ids,omitempty"`
	Values map[string]any `json:"values,omitempty"`
}

type Receipt struct {
	ID      string `json:"id,omitempty"`
	Version int64  `json:"version"`
}

type Entry struct {
	Node      string    `json:"node"`
	Iteration int       `json:"iteration"`
	Status    string    `json:"status"`
	Child     string    `json:"child,omitempty"`
	Delivery  string    `json:"delivery,omitempty"`
	At        time.Time `json:"at"`
}

type Run struct {
	Object   string     `json:"object"`
	RecordID string     `json:"recordId,omitempty"`
	ID       string     `json:"id"`
	Process  string     `json:"process"`
	Version  int64      `json:"version"`
	Status   string     `json:"status"`
	Node     string     `json:"node"`
	Parent   string     `json:"parent,omitempty"`
	Cause    string     `json:"cause,omitempty"`
	Assignee string     `json:"assignee,omitempty"`
	Form     Parameters `json:"form,omitempty"`
	Approval bool       `json:"approval,omitempty"`
	Task     Task       `json:"task,omitzero"`
	WakeAt   *time.Time `json:"wakeAt,omitempty"`
	History  []Entry    `json:"history"`
}

type Answer struct {
	Node   string         `json:"node"`
	Values map[string]any `json:"values"`
}

type Issue struct {
	Node  string `json:"node,omitempty"`
	Input string `json:"input"`
}

func (i *Issue) Error() string { return fmt.Sprintf("invalid workflow input %s.%s", i.Node, i.Input) }
func (i *Issue) Unwrap() error { return records.ErrInvalid }

type Repository interface {
	WorkflowDrafts(context.Context, access.Principal, string, int) (Page[DraftSummary], error)
	WorkflowRuns(context.Context, access.Principal, string, string, int) (Page[RunSummary], error)
	WorkflowDraft(context.Context, access.Principal, string) (Draft, error)
	SaveWorkflow(context.Context, access.Principal, string, Draft) (Draft, error)
	PublishWorkflow(context.Context, access.Principal, string, int64, bool) (Draft, error)
	WorkflowActions(context.Context, access.Principal) ([]Action, error)
	StartWorkflow(context.Context, access.Principal, string, string, Input, string) (Receipt, error)
	WorkflowRun(context.Context, access.Principal, string) (Run, error)
	RespondWorkflow(context.Context, access.Principal, string, string, Answer) error
	WorkflowInbox(context.Context, access.Principal) ([]Run, error)
}

type Transport interface {
	CheckDestination(context.Context, access.Principal, string) error
	SendWorkflow(context.Context, access.Principal, string, string, []byte) error
}
