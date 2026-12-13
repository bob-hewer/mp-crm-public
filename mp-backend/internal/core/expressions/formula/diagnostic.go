package formula

import (
	"errors"
	"unicode/utf16"
)

// Parser offsets are local UTF-8 byte positions. Convert only on failure, at
// the editor boundary. No authored identifiers or literals are reflected.
type span struct{ start, end int }
type diagnostic struct {
	span
	node     string
	actual   string
	expected []string
	err      error
}

func (d *diagnostic) Error() string { return d.err.Error() }
func (d *diagnostic) Unwrap() error { return d.err }

func (s span) issue(node string, err error) error {
	var inner *diagnostic
	if errors.As(err, &inner) {
		return err
	}
	return &diagnostic{span: s, node: node, err: err}
}

func (f *Formula) wrongKind(actual string, expected ...string) error {
	return &diagnostic{span: f.location, node: f.Op, err: ErrInvalid, actual: actual, expected: expected}
}

// DiagnosticParams gives Monaco a half-open range in UTF-16 code units.
func DiagnosticParams(source string, err error) map[string]any {
	var d *diagnostic
	if !errors.As(err, &d) || d.start < 0 || d.end < d.start || d.end > len(source) {
		return nil
	}
	units := func(i int) int { return len(utf16.Encode([]rune(source[:i]))) }
	params := map[string]any{"start": units(d.start), "end": units(d.end), "node": d.node}
	if d.actual != "" {
		params["actual"] = d.actual
		params["expected"] = d.expected
	}
	if errors.Is(err, ErrCurrencyMismatch) {
		params["reason"] = "currency_mismatch"
	}
	return params
}
