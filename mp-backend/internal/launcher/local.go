package launcher

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"mpcrm/internal/app"
	"mpcrm/internal/protocol"
)

type localHandler func(context.Context, *protocol.Catalog, string, map[string]any, io.Writer, io.Writer) (int, error)

var localCommands = map[string]localHandler{"start": start}

func checkLocal(c *protocol.Catalog, local map[string]localHandler) error {
	for _, name := range c.Names() {
		cmd, _ := c.Command(name)
		if cmd.Execution == "local" && local[name] == nil {
			return fmt.Errorf("missing local handler for %q", name)
		}
	}
	for name := range local {
		cmd, ok := c.Command(name)
		if !ok || cmd.Execution != "local" {
			return fmt.Errorf("local handler %q requires a local catalog entry", name)
		}
	}
	return nil
}

func start(ctx context.Context, c *protocol.Catalog, socket string, params map[string]any, out, logs io.Writer) (int, error) {
	detach, err := protocol.Value[bool](params, "detach")
	if err != nil {
		return clientExitCode(ctx, err), err
	}
	if detach {
		var ready string
		ready, err = app.Detach(ctx, c, socket)
		if err == nil {
			_, err = fmt.Fprintln(out, ready)
		}
	} else {
		err = app.Run(ctx, c, socket, logs)
	}
	if err == nil {
		return 0, nil
	}
	if errors.Is(err, app.ErrAlreadyRunning) && os.Getenv("MPCRM_DETACHED_START") == "1" {
		return app.ChildCollisionExit, err
	}
	// The foreground process reports the outcome of draining the application.
	if !detach {
		return 1, err
	}
	return clientExitCode(ctx, err), err
}
