// Package jobs owns background execution policy for all daemon services.
package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

var (
	ErrEmpty     = errors.New("no work is ready")
	ErrLeaseLost = errors.New("job lease lost")
	ErrInvalid   = errors.New("invalid job or schedule")
	ErrNotFound  = errors.New("job resource not found")
	ErrConflict  = errors.New("job resource conflict")
	ErrPermanent = errors.New("job cannot complete")
	// ErrKeepRetrying is reserved for work such as restoring a missing copy.
	ErrKeepRetrying = errors.New("job still requires recovery")
)

// Failure codes are safe to expose. Database details, private payloads and handler
// error text must never be serialized into queue monitoring responses.
const (
	FailureHandler       = "handler_failed"
	FailurePermanent     = "permanent_failure"
	FailureExhausted     = "retry_exhausted"
	FailureRepairPending = "repair_pending"
	FailureLeaseExpired  = "lease_expired"
)

func ValidFailureCode(code string) bool {
	switch code {
	case FailureHandler, FailurePermanent, FailureExhausted, FailureRepairPending, FailureLeaseExpired:
		return true
	}
	return false
}

// Request is submitted by a trusted producer. Clients never supply a queue ID.
type Request struct {
	Group, Kind, SubjectID, DedupKey string
	Payload                          json.RawMessage
	// NotBefore defers first eligibility without holding an executor. Zero means immediately.
	NotBefore time.Time
}

// Job is an internal execution envelope. Payload, checkpoint and lease token
// are deliberately excluded from JSON. HTTP surfaces publish explicit summaries.
type Job struct {
	ScheduleID    string          `json:"scheduleId,omitempty"`
	ID            string          `json:"id"`
	Group         string          `json:"group"`
	Kind          string          `json:"kind"`
	SubjectID     string          `json:"-"`
	QueueID       string          `json:"queueId,omitempty"`
	Token         string          `json:"-"`
	State         string          `json:"state"`
	Attempts      int             `json:"attempts"`
	Processed     int64           `json:"processed"`
	Payload       json.RawMessage `json:"-"`
	Checkpoint    json.RawMessage `json:"-"`
	CreatedAt     time.Time       `json:"createdAt"`
	RunAt         *time.Time      `json:"-"`
	CanCancel     bool            `json:"-"`
	LastError     string          `json:"lastError,omitempty"`
	LastFailureAt *time.Time      `json:"lastFailureAt,omitempty"`
	RowFailure    *RowFailure     `json:"-"`
}

// Finish publishes the result page, advances the cursor, increments Processed
// by this step's delta and releases the lane in the same commit.
type Step struct {
	Done               bool
	Processed          int64
	Checkpoint, Result json.RawMessage
	// NotBefore can defer an unfinished checkpoint, for example until the next payment poll.
	NotBefore time.Time
	// Committed indicates that the handler has already persisted this step and
	// its domain effects together in the fenced job transaction.
	Committed bool
}
type Store interface {
	Tick(context.Context) error
	Claim(context.Context, []string, time.Duration) (Job, error)
	Renew(context.Context, Job, time.Duration) error
	Finish(context.Context, Job, Step) error
	Fail(context.Context, Job, time.Duration, bool, Failure) error
}
type Handler func(context.Context, Job) (Step, error)
type ScheduleValidator func(context.Context, string, json.RawMessage) error
type definition struct {
	group    string
	run      Handler
	validate ScheduleValidator
	recovery func(json.RawMessage) bool
}

// Registry is constructed once during startup and remains read-only while serving.
type Registry struct {
	kinds map[string]definition
	names []string
}

func NewRegistry() *Registry { return &Registry{kinds: make(map[string]definition)} }
func (r *Registry) Register(group, kind string, h Handler, v ScheduleValidator) {
	if h == nil || group == "" || kind == "" {
		panic("incomplete job handler")
	}
	if _, ok := r.kinds[kind]; ok {
		panic("duplicate job handler: " + kind)
	}
	r.kinds[kind] = definition{group: group, run: h, validate: v}
	r.names = append(r.names, kind)
}
func (r *Registry) ValidateSchedule(ctx context.Context, subject, group, kind string, payload json.RawMessage) error {
	d, ok := r.kinds[kind]
	if !ok || d.group != group || d.validate == nil || subject == "" {
		return ErrInvalid
	}
	return d.validate(ctx, subject, payload)
}

// RegisterRecovery is for mandatory maintenance that must keep trying after
// repeated process crashes. These handlers cannot be scheduled by a user.
func (r *Registry) RegisterRecovery(group, kind string, h Handler) {
	r.RegisterCheckpointRecovery(group, kind, h, func(json.RawMessage) bool { return true })
}

// RegisterCheckpointRecovery lets an internal handler identify mandatory steps from
// its durable checkpoint. The runner needs this before calling the handler,
// including when the preceding worker died without reporting an error.
func (r *Registry) RegisterCheckpointRecovery(group, kind string, h Handler, required func(json.RawMessage) bool) {
	if required == nil {
		panic("missing recovery policy")
	}
	r.Register(group, kind, h, nil)
	d := r.kinds[kind]
	d.recovery = required
	r.kinds[kind] = d
}
