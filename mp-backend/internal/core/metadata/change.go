package metadata

import (
	"errors"
	"strings"
)

// These errors identify publication failures which callers may safely present
// without including source values, filesystem paths or database diagnostics.
var (
	ErrInvalidChange    = errors.New("invalid metadata change")
	ErrChangeForbidden  = errors.New("protected metadata change")
	ErrRoleKeyTaken     = errors.New("role key already in use")
	ErrRevisionConflict = errors.New("metadata revision changed")
)

// ChangeIssue is a client-safe address and reason for rejecting an object change.
type ChangeIssue struct {
	Object string         `json:"object"`
	Field  string         `json:"field,omitempty"`
	Path   string         `json:"path,omitempty"`
	Code   string         `json:"code"`
	Params map[string]any `json:"params,omitempty"`
}

type settingError struct {
	code   string
	params map[string]any
	err    error
}

func (e *settingError) Error() string { return e.err.Error() }
func (e *settingError) Unwrap() error { return e.err }

// InvalidSetting labels an internal cause with a stable reason. Only schema
// constants and declared bounds belong in its parameters.
func InvalidSetting(code string, params map[string]any, err error) error {
	return &settingError{code: code, params: params, err: err}
}

func expectedSettingType(kind string, err error) error {
	return InvalidSetting("invalid_type", map[string]any{"expected": kind}, err)
}

func AtObjectSource(object string, err error) error {
	return &SourceFileError{File: "definition/objects/" + object + ".json", Err: err}
}

// ObjectChangeIssue uses typed addresses and never copies exception text or
// filesystem and database identifiers into an API response.
func ObjectChangeIssue(err error) (ChangeIssue, bool) {
	var source *SourceFileError
	if !errors.As(err, &source) {
		return ChangeIssue{}, false
	}
	objectFile, ok := strings.CutPrefix(source.File, "definition/objects/")
	if !ok {
		return ChangeIssue{}, false
	}
	object, ok := strings.CutSuffix(objectFile, ".json")
	if !ok || !ValidObjectKey(object) {
		return ChangeIssue{}, false
	}

	issue := ChangeIssue{Object: object, Code: "invalid_value"}
	var address *SourcePathError
	if errors.As(source.Err, &address) {
		issue.Path = address.Path
		if parts := pointerParts(address.Path); len(parts) >= 2 && (parts[0] == "fields" || parts[0] == "relations") && validIdentifier(parts[1], fieldName) {
			issue.Field = parts[1]
		}
	}
	var reason *settingError
	if errors.As(source.Err, &reason) {
		issue.Code, issue.Params = reason.code, reason.params
	}
	return issue, true
}

// Address returns decoded setting keys in the public source document.
func (i ChangeIssue) Address() []string {
	if parts := pointerParts(i.Path); len(parts) > 0 {
		return parts
	}
	if i.Field != "" {
		return []string{"fields", i.Field}
	}
	return []string{}
}
