package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

const (
	requestTimeout = 5 * time.Second
	connectTimeout = 2 * time.Second
	writeTimeout   = 5 * time.Second
	maxRequest     = 64 << 10
	maxFrame       = 1 << 20 // Includes the terminating newline.
	mediaNDJSON    = "application/x-ndjson"
)

type emitFrame func(name, message string, data map[string]any) error
type wireHandler func(context.Context, map[string]any, emitFrame) (Reply, error)

// CommandError is a deliberate, user-visible failure. Other errors stay in the application log.
type CommandError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *CommandError) Error() string { return e.Code + ": " + e.Message }

type Event struct {
	Type    string         `json:"type"`
	Event   string         `json:"event,omitempty"`
	Message string         `json:"message"`
	OK      *bool          `json:"ok,omitempty"`
	Data    map[string]any `json:"data,omitempty"`
	Error   *CommandError  `json:"error,omitempty"`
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
		out["message"] = e.Message
	}
	if e.Error != nil {
		out["error"] = e.Error
	}
	return json.Marshal(out)
}

func success(reply Reply) Event {
	if reply.Data == nil {
		reply.Data = map[string]any{}
	}
	ok := true
	return Event{Type: "result", OK: &ok, Message: reply.Message, Data: reply.Data}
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
	// Service-owned data may contain custom JSON marshalers. Enforce the
	// same frame grammar and nesting limit here before any bytes are sent.
	if _, err := decodeEvent(b); err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

var errNoResult = errors.New("final result was not received")
