// The wire format describes transport envelopes. Command arguments and
// application-owned item/result data have no separate protocol catalog.
package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"mpcrm/internal/utils/jsonutil"
)

const (
	Version     = 3
	maxRequest  = 64 << 10
	maxFrame    = 1 << 20 // Includes the newline.
	mediaNDJSON = "application/x-ndjson"
)

type transportLimits struct{ connect, headers, read, write time.Duration }

var defaultLimits = transportLimits{connect: 2 * time.Second, headers: 5 * time.Second, read: 5 * time.Second, write: 5 * time.Second}

type Request struct {
	Version int      `json:"version"`
	Args    []string `json:"args"`
	Cwd     string   `json:"cwd"`
}

// CommandError is a deliberate user-facing failure. The frame carries its
// application code in error and its process exit status in the result envelope.
type CommandError struct {
	Code     string `json:"code"`
	Message  string `json:"message"`
	ExitCode int    `json:"-"`
}

func (e *CommandError) Error() string { return e.Code + ": " + e.Message }

func ExitCode(err error) int {
	if err == nil {
		return 0
	}
	var e *CommandError
	if errors.As(err, &e) && e != nil && e.ExitCode >= 1 && e.ExitCode <= 255 {
		return e.ExitCode
	}
	return 1
}

type Frame struct {
	Type     string
	Stream   string
	Text     string
	Data     any
	ExitCode int
	Error    *CommandError
	hasText  bool
	hasData  bool
}

// MarshalJSON preserves the difference between absent optional members, empty
// strings and JSON null when a validated frame is forwarded to NDJSON output.
func (f Frame) MarshalJSON() ([]byte, error) {
	fields := map[string]any{"type": f.Type}
	switch f.Type {
	case "output":
		fields["stream"] = f.Stream
		fields["text"] = f.Text
	case "item":
		fields["data"] = f.Data
		if f.hasText || f.Text != "" {
			fields["text"] = f.Text
		}
	case "result":
		fields["exitCode"] = f.ExitCode
		if f.hasData || f.Data != nil {
			fields["data"] = f.Data
		}
		if f.Error != nil {
			fields["error"] = f.Error
		}
	default:
		return nil, fmt.Errorf("unknown frame type %q", f.Type)
	}
	return json.Marshal(fields)
}

func readInt(v any) (int, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	i, err := strconv.Atoi(string(n))
	return i, err == nil
}

func decodeFrame(raw []byte) (Frame, error) {
	obj, err := jsonutil.ParseObject(raw)
	if err != nil {
		return Frame{}, err
	}
	kind, _ := obj["type"].(string)
	f := Frame{Type: kind}
	f.Data, f.hasData = obj["data"]
	f.Text, f.hasText = obj["text"].(string)
	if _, present := obj["text"]; present && !f.hasText {
		return Frame{}, errors.New("frame text must be a string")
	}
	switch kind {
	case "output":
		f.Stream, _ = obj["stream"].(string)
		if len(obj) != 3 || (f.Stream != "stdout" && f.Stream != "stderr") || !f.hasText {
			return Frame{}, errors.New("invalid output frame")
		}
	case "item":
		if !f.hasData || len(obj) != 2 && !(len(obj) == 3 && f.hasText) {
			return Frame{}, errors.New("invalid item frame")
		}
	case "result":
		code, ok := readInt(obj["exitCode"])
		if !ok || code < 0 || code > 255 {
			return Frame{}, errors.New("invalid result exitCode")
		}
		f.ExitCode = code
		count := 2
		if f.hasData {
			count++
		}
		if code != 0 {
			fault, _ := obj["error"].(map[string]any)
			name, _ := fault["code"].(string)
			msg, _ := fault["message"].(string)
			if len(fault) != 2 || name == "" || msg == "" {
				return Frame{}, errors.New("invalid result error")
			}
			f.Error = &CommandError{Code: name, Message: msg, ExitCode: code}
			count++
		}
		if len(obj) != count {
			return Frame{}, errors.New("invalid result envelope")
		}
	default:
		return Frame{}, fmt.Errorf("unknown frame type %q", kind)
	}
	return f, nil
}

func frameBytes(f Frame) ([]byte, error) {
	raw, err := json.Marshal(f)
	if err != nil {
		return nil, err
	}
	if len(raw) >= maxFrame {
		return nil, fmt.Errorf("frame exceeds %d bytes", maxFrame)
	}
	// Custom data marshalers must also respect duplicate-key and nesting limits.
	if _, err := decodeFrame(raw); err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func failure(code, message string, status int) Frame {
	return Frame{Type: "result", ExitCode: status, Error: &CommandError{Code: code, Message: message, ExitCode: status}}
}

var errNoResult = errors.New("final result was not received")
