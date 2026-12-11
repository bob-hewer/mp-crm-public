package metadata

import (
	"errors"
	"strings"
)

// A relationship between multiple inputs (such as duplicate option IDs) has no
// single invalid member. Keep its diagnostic, but never guess a repair address.
var ambiguousSource = errors.New("ambiguous metadata input")

func prefixSourcePath(prefix string, err error) error {
	if errors.Is(err, ambiguousSource) {
		return err
	}
	var at *SourcePathError
	if errors.As(err, &at) {
		return AtSourcePath(prefix+at.Path, at.Err)
	}
	return AtSourcePath(prefix, err)
}

// Grant deltas are validated using UUID-based flat keys. Restore the authored
// address before using a diagnostic to repair a grouped role-key file.
func (roles roleKeyIndex) grantSourceError(file string, source document, kind aclFileKind, err error) error {
	wrap := func(err error) error { return &SourceFileError{File: file, Err: err} }
	for name := range source {
		if name == "grants" || kind.header(name) {
			return wrap(err)
		}
	}
	var at *SourcePathError
	if !errors.As(err, &at) {
		return wrap(err)
	}
	parts := strings.Split(strings.TrimPrefix(at.Path, "/"), "/")
	if len(parts) == 1 && kind.header(parts[0]) {
		return wrap(AtSourcePath("/$"+parts[0], at.Err))
	}
	if len(parts) < 2 || parts[0] != "grants" {
		return wrap(ambiguousSource)
	}
	identity := strings.Split(strings.ReplaceAll(parts[1], "~1", "/"), "/")
	if len(identity) < 2 || roles.byID[identity[0]] == "" {
		return wrap(ambiguousSource)
	}
	identity[0] = roles.byID[identity[0]]
	return wrap(AtSourcePath("/"+strings.Join(append(identity, parts[2:]...), "/"), at.Err))
}
