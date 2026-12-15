package pipelines

import (
	"context"
	"fmt"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

var (
	ErrWIP           = fmt.Errorf("%w: pipeline capacity reached", records.ErrConflict)
	ErrModelRevision = fmt.Errorf("%w: pipeline model has changed", records.ErrConflict)
)

type Action struct {
	From     string   `json:"from"`
	To       string   `json:"to"`
	Kind     string   `json:"kind"`
	Required []string `json:"required,omitempty"`
}

type Command struct {
	ModelRevision string         `json:"modelRevision"`
	Version       int64          `json:"version"`
	To            string         `json:"to"`
	Values        map[string]any `json:"values"`
}

type Visit struct {
	Stage           string     `json:"stage"`
	EnteredAt       time.Time  `json:"enteredAt"`
	ExitedAt        *time.Time `json:"exitedAt,omitempty"`
	DurationSeconds int64      `json:"durationSeconds"`
}

type State struct {
	Pipeline      string   `json:"pipeline,omitempty"`
	ModelRevision string   `json:"modelRevision"`
	Version       int64    `json:"version"`
	Field         string   `json:"field"`
	Stage         string   `json:"stage"`
	Kind          string   `json:"kind"`
	Transitions   []Action `json:"transitions"`
	History       []Visit  `json:"history"`
	NextBefore    int64    `json:"nextBefore,omitempty"`
}

type Repository interface {
	Pipeline(context.Context, access.Principal, records.Ref, int64) (State, error)
	Transition(context.Context, access.Principal, records.Ref, Command, bool) (records.Row, error)
}
