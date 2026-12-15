package cli

import (
	"encoding/json"
	"fmt"
	"io"
)

type checkedWriter struct{ io.Writer }

func (w checkedWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	if err == nil && n != len(p) {
		err = io.ErrShortWrite
	}
	return n, err
}

// Render forwards protocol frames synchronously. In text mode Client.Call
// returns the terminal error to the caller for one diagnostic.
func Render(out, diag io.Writer, mode string) func(Frame) error {
	out, diag = checkedWriter{out}, checkedWriter{diag}
	enc := json.NewEncoder(out)
	return func(f Frame) error {
		if mode == "ndjson" {
			return enc.Encode(f)
		}
		switch f.Type {
		case "output":
			dest := out
			if f.Stream == "stderr" {
				dest = diag
			}
			_, err := io.WriteString(dest, f.Text)
			return err
		case "item":
			if f.hasText || f.Text != "" {
				_, err := fmt.Fprintln(out, f.Text)
				return err
			}
			return enc.Encode(f.Data)
		default:
			return nil
		}
	}
}
