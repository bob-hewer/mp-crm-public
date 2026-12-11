package cli

import (
	"io"
	"path/filepath"
	"testing"
)

// Only the process that owns the listening socket should construct server services.
func TestModeSelectedBeforeServiceInitialization(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "unused")
	for _, tt := range []struct {
		args   []string
		server bool
	}{
		{[]string{"start"}, true}, {[]string{"start", "-d=false"}, true},
		{[]string{"start", "-d"}, false}, {[]string{"start", "--help"}, false},
		{[]string{"status"}, false}, {[]string{"shutdown"}, false},
		{[]string{"echo", "-t", "hello"}, false}, {nil, false},
	} {
		c, err := New(append([]string{"--runtime-dir", dir}, tt.args...), io.Discard, io.Discard)
		if err != nil {
			t.Fatalf("%v: %v", tt.args, err)
		}
		switch c.Current.(type) {
		case *Server:
			if !tt.server {
				t.Errorf("%v unexpectedly initialized a server", tt.args)
			}
		case *Client:
			if tt.server {
				t.Errorf("%v: wrong mode", tt.args)
			}
		default:
			t.Errorf("%v: unknown mode %T", tt.args, c.Current)
		}
	}
}
