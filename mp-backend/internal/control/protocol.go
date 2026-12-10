// Package control carries command requests and ordered result streams over local HTTP.
package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

const (
	RequestTimeout = 5 * time.Second
	connectTimeout = 2 * time.Second
	writeTimeout   = 5 * time.Second
	maxRequest     = 64 << 10
	maxFrame       = 1 << 20 // Includes the terminating newline.
	mediaNDJSON    = "application/x-ndjson"
)

type Params = map[string]any
type Emit func(string, map[string]any) error
type Handler func(context.Context, map[string]any, Emit) (map[string]any, error)

// CommandError is a deliberate, user-visible failure. Other errors stay in the application log.
type CommandError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *CommandError) Error() string { return e.Code + ": " + e.Message }

type Event struct {
	Type  string         `json:"type"`
	Event string         `json:"event,omitempty"`
	OK    *bool          `json:"ok,omitempty"`
	Data  map[string]any `json:"data,omitempty"`
	Error *CommandError  `json:"error,omitempty"`
}

// An empty object is valid data and must remain distinct from an absent data member.
func (e Event) MarshalJSON() ([]byte, error) {
	out := map[string]any{"type": e.Type}
	if e.Event != "" {
		out["event"] = e.Event
	}
	if e.OK != nil {
		out["ok"] = *e.OK
	}
	if e.Data != nil {
		out["data"] = e.Data
	}
	if e.Error != nil {
		out["error"] = e.Error
	}
	return json.Marshal(out)
}

func success(data map[string]any) Event {
	ok := true
	return Event{Type: "result", OK: &ok, Data: data}
}

func failure(code, message string) Event {
	ok := false
	return Event{Type: "result", OK: &ok, Error: &CommandError{code, message}}
}

func frameBytes(e Event) ([]byte, error) {
	b, err := json.Marshal(e)
	if err != nil {
		return nil, err
	}
	if len(b) >= maxFrame {
		return nil, fmt.Errorf("frame exceeds %d bytes", maxFrame)
	}
	return append(b, '\n'), nil
}

var errNoResult = errors.New("final result was not received")
