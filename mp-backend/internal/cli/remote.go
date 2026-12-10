package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
)

// Call sends a parsed remote command and renders each event as it arrives.
func (in Invocation) Call(ctx context.Context, c *Catalog, socket string, out io.Writer) error {
	mode, err := Value[string](in.Globals, "output")
	if err != nil {
		return err
	}
	return NewClient(socket, c).Call(ctx, in.Command, in.Params, Render(out, mode))
}

// LocalStatus reports what the calling process observed when it could not
// connect. An instance holding the lock can be starting or draining.
func (in Invocation) LocalStatus(out io.Writer, active bool) error {
	mode, err := Value[string](in.Globals, "output")
	if err != nil {
		return err
	}
	message, state := "Server is not running", "stopped"
	if active {
		message, state = "Server is running, control interface unavailable", "unavailable"
	}
	return Render(out, mode)(success(Reply{Message: message, Data: map[string]any{"applicationState": state}}))
}

// InstanceStatus is the identity and state needed to recognize a launched child.
type InstanceStatus struct {
	ID    string
	PID   int64
	State string
}

func (c *Client) Instance(ctx context.Context) (InstanceStatus, error) {
	var result map[string]any
	err := c.Call(ctx, "status", map[string]any{}, func(e Event) error {
		if e.Type == "result" {
			result = e.Data
		}
		return nil
	})
	if err != nil {
		return InstanceStatus{}, err
	}
	id, idErr := Value[string](result, "instanceId")
	pid, pidErr := readInteger(result, "pid")
	version, versionErr := readInteger(result, "protocolVersion")
	state, stateErr := Value[string](result, "applicationState")
	if err := errors.Join(idErr, pidErr, versionErr, stateErr); err != nil {
		return InstanceStatus{}, err
	}
	if version != int64(c.catalog.Version()) || id == "" || pid <= 0 {
		return InstanceStatus{}, errors.New("incompatible status response")
	}
	return InstanceStatus{ID: id, PID: pid, State: state}, nil
}

func readInteger(result map[string]any, name string) (int64, error) {
	number, err := Value[json.Number](result, name)
	if err != nil {
		return 0, err
	}
	return number.Int64()
}
