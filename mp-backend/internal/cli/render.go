package cli

import (
	"encoding/json"
	"fmt"
	"io"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
)

// Render writes one validated event synchronously. A failed terminal is returned
// by Client.Call as a diagnostic, and also belongs in the machine-readable stream.
func Render(out io.Writer, mode string, command protocol.Command) func(control.Event) error {
	encoder := json.NewEncoder(out)
	return func(event control.Event) error {
		if mode == "ndjson" {
			return encoder.Encode(event)
		}
		if event.Error != nil {
			return nil
		}
		message := command.Result
		if event.Type == "event" {
			spec, ok := command.Events[event.Event]
			if !ok {
				return fmt.Errorf("unknown event %q", event.Event)
			}
			message = &spec
		}
		line, err := message.Render(event.Data)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, line)
		return err
	}
}
