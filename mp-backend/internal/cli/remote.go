package cli

import (
	"context"
	"io"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
)

// Call sends a parsed remote command and renders each event as it arrives.
func (in Invocation) Call(ctx context.Context, c *protocol.Catalog, socket string, out io.Writer) error {
	mode, err := protocol.Value[string](in.Globals, "output")
	if err != nil {
		return err
	}
	command, _ := c.Command(in.Command)
	return control.NewClient(socket, c).Call(ctx, in.Command, in.Params, Render(out, mode, command))
}
