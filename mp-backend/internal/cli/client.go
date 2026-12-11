package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
)

// Client executes one console invocation and renders its output locally.
type Client struct {
	outputErr  error
	invocation Invocation
	socket     string
	out        io.Writer
	render     func(Event) error
	ended      bool
	exitCode   int
	http       *http.Client
	commands   *commands
}

func newClientMode(in Invocation, socket string, registry *commands, out io.Writer) *Client {
	c := newClient(socket, registry)
	c.invocation, c.socket, c.out = in, socket, out
	mode, _ := in.Globals["output"].(string)
	c.render = Render(out, mode)
	return c
}

// run handles commands that do not own a listening socket.
func (c *Client) run(ctx context.Context) (int, error) {
	if c.ended {
		return c.outcome(ctx, nil)
	}
	in := c.invocation
	if in.Help {
		_, err := fmt.Fprint(c.out, Help(c.commands, in.Command))
		return ExitCode(err), err
	}
	if in.Command == start.name {
		message, err := Detach(ctx, c.commands, c.socket)
		if err == nil {
			err = c.end(ctx, Reply{Message: message}, 0)
		}
		return c.outcome(ctx, err)
	}

	err := c.Call(ctx, in.Command, in.Params, func(e Event) error { return c.consume(ctx, e) })
	if in.Command == Status.name && IsOffline(err) && ctx.Err() == nil {
		var active bool
		active, err = InstanceActive(c.socket)
		if err == nil {
			message, state := "Server is not running", "stopped"
			if active {
				message, state = "Server is running, control interface unavailable", "unavailable"
			}
			err = c.end(ctx, Reply{Message: message, Data: map[string]any{"applicationState": state}}, 0)
		}
	}
	return c.outcome(ctx, err)
}

// A local End chooses the process status. An interrupted or failed transport takes precedence.
func (c *Client) outcome(ctx context.Context, err error) (int, error) {
	if err == nil {
		err = c.outputErr
	}
	if err == nil && c.ended {
		return c.exitCode, nil
	}
	return clientExitCode(ctx, err), err
}

// InstanceStatus is the identity and state needed to recognize a launched child.
type InstanceStatus struct {
	ID    string
	PID   int64
	State string
}

func (c *Client) Instance(ctx context.Context) (InstanceStatus, error) {
	var result map[string]any
	err := c.Call(ctx, Status.name, map[string]any{}, func(e Event) error {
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
	if version != int64(c.commands.Version()) || id == "" || pid <= 0 {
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
