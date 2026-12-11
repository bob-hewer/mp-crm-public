package cli

import (
	"context"
	"errors"
	"fmt"
)

type streamKey struct{}

// Response prints a line in the current mode. On the server, a command context
// also sends it to the caller. A background context writes to the console.
func (c *CLI) Response(ctx context.Context, text string) error {
	return c.responseItem(ctx, "log", text, nil)
}

func (c *CLI) responseItem(ctx context.Context, name, message string, data map[string]any) error {
	if c.Current == nil {
		return errors.New("CLI has no current mode")
	}
	if data == nil {
		data = map[string]any{}
	}
	return c.Current.response(ctx, Event{Type: "event", Event: name, Message: message, Data: data})
}

// End completes this command with a process exit status in the range 0..255.
// In server mode the terminal frame is flushed before End returns.
func (c *CLI) End(ctx context.Context, code int) error {
	if code < 0 || code > 255 {
		return fmt.Errorf("invalid exit code %d (expected 0 to 255)", code)
	}
	if c.Current == nil {
		return errors.New("CLI has no current mode")
	}
	return c.Current.end(ctx, Reply{}, code)
}

func (c *CLI) endReply(ctx context.Context, reply Reply) error {
	if c.Current == nil {
		return errors.New("CLI has no current mode")
	}
	return c.Current.end(ctx, reply, 0)
}

func (s *Server) commandStream(ctx context.Context) (*stream, error) {
	out, _ := ctx.Value(streamKey{}).(*stream)
	if out == nil || out.owner != s.cli {
		return nil, errors.New("no active command for this server")
	}
	return out, nil
}

func (s *Server) response(ctx context.Context, event Event) error {
	if ctx.Value(streamKey{}) == nil {
		s.cli.console.Print(event.Message)
		return nil
	}
	out, err := s.commandStream(ctx)
	if err != nil {
		return err
	}
	return out.respond(event, s.cli.console)
}

// A shared lifecycle operation logs completion once, then calls finishCommand
// separately for each caller that is waiting for that completion.
func (s *Server) finishCommand(ctx context.Context, reply Reply, code int) error {
	out, err := s.commandStream(ctx)
	if err != nil {
		return err
	}
	return out.end(reply, code)
}

func (s *Server) end(ctx context.Context, reply Reply, code int) error {
	if err := s.finishCommand(ctx, reply, code); err != nil {
		return err
	}
	if reply.Message != "" {
		s.cli.console.Print(reply.Message)
	}
	return nil
}

func (c *Client) response(ctx context.Context, event Event) error {
	return c.consume(ctx, event)
}

func (c *Client) end(ctx context.Context, reply Reply, code int) error {
	return c.consume(ctx, terminalEvent(reply, code))
}

// Local and remote commands share one output stream per client invocation.
// Preserve write failures even when a local handler subsequently calls End(0).
func (c *Client) consume(ctx context.Context, event Event) error {
	if c.ended {
		return errCommandEnded
	}
	if event.Type == "result" {
		c.ended = true
		if event.Error != nil {
			c.exitCode = event.Error.ExitCode()
		}
	}
	if c.outputErr == nil {
		c.outputErr = ctx.Err()
	}
	if c.outputErr == nil {
		c.outputErr = c.render(event)
	}
	if c.outputErr != nil {
		c.exitCode = 1
	}
	return c.outputErr
}
