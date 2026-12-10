package cli

import (
	"encoding/json"
	"fmt"
	"io"
)

// Render writes events immediately. A terminal without a message simply ends
// the stream, whereas an empty intermediate message is a valid line of output.
func Render(out io.Writer, mode string) func(Event) error {
	enc := json.NewEncoder(out)
	return func(e Event) error {
		if mode == "ndjson" {
			return enc.Encode(e)
		}
		if e.Error != nil || (e.Type == "result" && e.Message == "") {
			return nil
		}
		_, err := fmt.Fprintln(out, e.Message)
		return err
	}
}
