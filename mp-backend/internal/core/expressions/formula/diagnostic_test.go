package formula

import (
	"errors"
	"testing"
)

func TestEditorDiagnostics(t *testing.T) {
	kinds := map[string]string{"qty": "integer", "x": "text", "ok": "boolean"}
	for _, tc := range []struct {
		source, node string
		start, end   int
	}{
		{"{missing}", "field", 0, 9},
		{"{qty} +", "token", 7, 7},
		{"{qty} / / 2", "token", 8, 9},
		{"💰 Итого {{ {x} / 2 }}", "field", 12, 15},
		{"IF({ok}, 3, {x})", "field", 12, 15},
		{"IF({qty}, 3, 4)", "field", 3, 8},
		{"FOO({qty})", "call", 0, 3},
	} {
		_, err := Compile(tc.source, func(path string) (string, error) { return kinds[path], nil })
		params := DiagnosticParams(tc.source, err)
		if !errors.Is(err, ErrInvalid) || params["start"] != tc.start || params["end"] != tc.end || params["node"] != tc.node {
			t.Errorf("%s: %v %v", tc.source, params, err)
		}
	}
}
