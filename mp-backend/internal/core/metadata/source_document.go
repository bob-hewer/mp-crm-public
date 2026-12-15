package metadata

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"path"
	"strconv"
	"strings"

	"mpcrm/internal/utils/jsonutil"
)

// The revision header belongs to the source file, outside the definition or ACL.
// Unmarked files from earlier installations remain readable during publication.
func parseSourceDocument(raw []byte) (document, error) {
	doc, _, _, err := DecodeSourceFile("", raw)
	return doc, err
}

// Object ACL v2 replaces the whole General grant. Keep that distinction while
// combining factory and installation layers; all other domain data is header-free.
func parseFileDocument(file string, raw []byte) (document, error) {
	doc, format, _, err := DecodeSourceFile(file, raw)
	if err == nil && format == 2 {
		doc["FormatVersion"] = json.Number("2")
	}
	return doc, err
}

// SourceFormat validates a document's format for its specific collection.
// Unnumbered installation files have the original format.
func SourceFormat(file string, doc map[string]any) (int, error) {
	v, exists := doc["FormatVersion"]
	if !exists || v == json.Number("1") {
		return 1, nil
	}
	if v == json.Number("2") && path.Dir(file) == ObjectACLDirectory && strings.HasSuffix(file, ".json") && ValidObjectKey(strings.TrimSuffix(path.Base(file), ".json")) {
		return 2, nil
	}
	return 0, ErrUnsupportedFormat
}

// DecodeSourceFile separates format and edit revision from the authorable document.
// A zero revision identifies an unnumbered legacy input.
func DecodeSourceFile(file string, raw []byte) (map[string]any, int, uint16, error) {
	doc, err := jsonutil.ParseObject(raw)
	if err != nil {
		return nil, 0, 0, err
	}
	format, err := SourceFormat(file, doc)
	if err != nil {
		return nil, 0, 0, AtSourcePath("/FormatVersion", InvalidSetting("unsupported_format", nil, err))
	}
	var rev uint64
	if v, ok := doc["RevisionVersion"]; ok {
		n, ok := v.(json.Number)
		if ok {
			rev, err = strconv.ParseUint(string(n), 10, 16)
		}
		if !ok || err != nil || rev == 0 {
			return nil, 0, 0, AtSourcePath("/RevisionVersion", InvalidSetting("value_out_of_range", map[string]any{"min": 1, "max": 65535}, errors.New("expected an integer between 1 and 65535")))
		}
	}
	delete(doc, "RevisionVersion")
	delete(doc, "FormatVersion")
	return doc, format, uint16(rev), nil
}

var ErrUnsupportedFormat = errors.New("unsupported metadata FormatVersion")

// SourcePointer addresses a member of an authored document. Keys in an
// accepted settings map may themselves contain JSON Pointer delimiters.
func SourcePointer(parts ...string) string {
	var path strings.Builder
	for _, part := range parts {
		path.WriteByte('/')
		path.WriteString(escapePointer(part))
	}
	return path.String()
}

// SourcePathError locates a validation error without parsing diagnostics that may contain input.
type SourcePathError struct {
	Path string
	Err  error

	// ArrayItemKeys records the declared identifier at each indexed segment
	// of Path. A list without a declaration has no stable item key.
	ArrayItemKeys map[int]string
}

func (e *SourcePathError) Error() string        { return e.Path + ": " + e.Err.Error() }
func (e *SourcePathError) Unwrap() error        { return e.Err }
func (e *SourcePathError) Repairable() bool     { return !errors.Is(e.Err, ambiguousSource) }
func AtSourcePath(path string, err error) error { return &SourcePathError{Path: path, Err: err} }

type SourceFileError struct {
	File string
	Err  error
}

func (e *SourceFileError) Error() string { return e.File + ": " + e.Err.Error() }
func (e *SourceFileError) Unwrap() error { return e.Err }

func copySources(files map[string][]byte) map[string][]byte {
	out := maps.Clone(files)
	for path, raw := range out {
		out[path] = bytes.Clone(raw)
	}
	return out
}

// WithSourceFiles attaches the exact accepted custom sources to a fresh catalog.
// The effective digest used by record readers remains independent of file formatting.
func (c *Catalog) WithSourceFiles(files map[string][]byte) *Catalog {
	next := *c
	next.sourceFiles = copySources(files)
	return &next
}
func (c *Catalog) SourceFiles() map[string][]byte { return copySources(c.sourceFiles) }

// InstanceObject identifies an installation-owned definition, excluding
// factory objects even when the administrator has added custom fields.
func (c *Catalog) InstanceObject(key string) bool { return c.installationObjects[key] }

// WithInitializedRoles binds acknowledgment of role creation to the SQL
// transaction accepting its grants. Only a dedicated role initialization may
// preserve the originating graph's idempotent response.
func (c *Catalog) WithInitializedRoles(keys map[string]string, onlyRoleACL bool) *Catalog {
	copy := *c
	copy.initializedRoles = maps.Clone(keys)
	copy.onlyRoleACL = onlyRoleACL && len(keys) > 0
	return &copy
}
func (c *Catalog) InitializedRoles() map[string]string { return maps.Clone(c.initializedRoles) }
func (c *Catalog) CanReplayInitializedRoles() bool     { return c.onlyRoleACL }
