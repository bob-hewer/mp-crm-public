package metadata

import (
	"errors"
	"strings"
)

// A relationship between multiple inputs (such as duplicate option IDs) has no
// single invalid member. Its diagnostic can identify the enclosing setting.
var ambiguousSource = errors.New("ambiguous metadata input")

func prefixSourcePath(prefix string, err error) error {
	var at *SourcePathError
	if errors.As(err, &at) {
		path := &SourcePathError{Path: prefix + at.Path, Err: at.Err}
		if len(at.ArrayItemKeys) > 0 {
			path.ArrayItemKeys = make(map[int]string, len(at.ArrayItemKeys))
			depth := strings.Count(prefix, "/")
			for index, key := range at.ArrayItemKeys {
				path.ArrayItemKeys[depth+index] = key
			}
		}
		return path
	}
	return AtSourcePath(prefix, err)
}

func sourceArrayIndex(prefix string, itemKey string, err error) error {
	index := prefixSourcePath(prefix, err)
	if path, ok := index.(*SourcePathError); ok && itemKey != "" {
		if path.ArrayItemKeys == nil {
			path.ArrayItemKeys = map[int]string{}
		}
		path.ArrayItemKeys[0] = itemKey
	}
	return index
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
