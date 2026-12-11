package publication

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"path"
	"reflect"
	"slices"

	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// Keep the files that were observed distinct from repaired or normalized content.
// The journal checks the original bytes again after capturing its preimages.
type sourceImages struct {
	freshInstall             bool
	observed, overlay, prior map[string][]byte
	accepted                 string
}

var directories = [...]string{ObjectDefinitions: "definition/objects", ObjectPolicies: "acl/objects", FieldTypes: "definition/field-types", AdminPolicies: "acl/admin", FilePolicies: "acl/files", RoleDefinitions: "acl/roles"}

func (c Changes) entries() []map[string]json.RawMessage {
	return []map[string]json.RawMessage{c.Objects, c.ACL, c.FieldTypes, c.Admin, c.Files, c.Roles}
}
func (c Changes) count() int {
	return len(c.Objects) + len(c.ACL) + len(c.FieldTypes) + len(c.Admin) + len(c.Files) + len(c.Roles)
}
func collectFiles(root fs.FS) (map[string][]byte, error) {
	files := map[string][]byte{}
	if root == nil {
		return files, nil
	}
	err := fs.WalkDir(root, ".", func(name string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e.IsDir() {
			return nil
		}
		if !e.Type().IsRegular() {
			return fmt.Errorf("invalid metadata file %s", name)
		}
		if !strings.HasSuffix(name, ".json") {
			return nil
		}
		raw, err := fs.ReadFile(root, name)
		if err != nil {
			return err
		}
		files[name] = raw
		return nil
	})
	return files, err
}

type fileOverlay struct {
	fs.FS
	files    map[string][]byte
	observed map[string][]byte
	prior    map[string][]byte
}

func (o fileOverlay) ReadFile(name string) ([]byte, error) {
	raw, ok := o.files[name]
	if !ok {
		raw, ok = o.observed[name]
	}
	if ok {
		// A missing header on a previously accepted v2 file must never turn a
		// complete denial into a v1 delta inheriting General's bootstrap grants.
		if prior := o.prior[name]; prior != nil && !bytes.Equal(raw, prior) && path.Dir(name) == metadata.ObjectACLDirectory {
			_, oldFormat, _, err := metadata.DecodeSourceFile(name, prior)
			if err != nil {
				return nil, fmt.Errorf("invalid accepted source for %s: %w", name, err)
			}
			if oldFormat == 2 {
				doc, parseErr := jsonutil.ParseObject(raw)
				format, formatErr := metadata.SourceFormat(name, doc)
				if parseErr == nil && formatErr == nil && format < oldFormat {
					return nil, &metadata.SourceFileError{File: name, Err: metadata.AtSourcePath("/FormatVersion", errors.New("accepted ACL format cannot be downgraded"))}
				}
			}
		}
		return raw, nil
	}
	if strings.HasSuffix(name, ".json") {
		return nil, metadata.ErrRevisionConflict
	}
	return fs.ReadFile(o.FS, name)
}
func (s sources) view(root fs.FS) fs.FS {
	if root == nil {
		return root
	}
	return fileOverlay{root, s.overlay, s.observed, s.prior}
}

// Compare the authorable document independent of member order and whitespace.
// Header values are derived by the publisher. They can never authorize a save.
func versionFile(file string, raw, prior []byte) ([]byte, error) {
	body, format, _, err := metadata.DecodeSourceFile(file, raw)
	if err != nil {
		return nil, err
	}
	rev := uint16(1)
	if prior != nil {
		old, priorFormat, n, err := metadata.DecodeSourceFile(file, prior)
		if err != nil || n == 0 {
			return nil, errors.New("invalid accepted source version")
		}
		if format == priorFormat && reflect.DeepEqual(body, old) {
			return prior, nil
		}
		if n < 65535 {
			rev = n + 1
		}
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	content := fmt.Appendf(nil, `{"FormatVersion":%d,"RevisionVersion":%d`, format, rev)
	if len(encoded) > 2 {
		content = append(content, ',')
		content = append(content, encoded[1:len(encoded)-1]...)
	}
	content = append(content, '}')
	var formatted bytes.Buffer
	if err = json.Indent(&formatted, content, "", "  "); err != nil {
		return nil, err
	}
	return append(formatted.Bytes(), '\n'), nil
}

// Finalize normalized and recovered files together. Never advance on a no-op
// or trust a hand-edited revision. A formatting-only edit returns to accepted bytes.
func (s sources) versionChanges(ch *Changes) (map[string][]byte, error) {
	result := maps.Clone(s.observed)
	if result == nil {
		result = map[string][]byte{}
	}
	maps.Copy(result, s.overlay)
	sets := ch.entries()
	for i, files := range sets {
		for k, v := range files {
			file := directories[i] + "/" + k + ".json"
			if v == nil {
				delete(result, file)
			} else {
				result[file] = v
			}
		}
	}
	out := Changes{Objects: map[string]json.RawMessage{}, ACL: map[string]json.RawMessage{}, FieldTypes: map[string]json.RawMessage{}, Admin: map[string]json.RawMessage{}, Files: map[string]json.RawMessage{}, Roles: map[string]json.RawMessage{}}
	sets = out.entries()
	for f := range s.observed {
		if _, ok := result[f]; !ok {
			idx := slices.Index(directories[:], path.Dir(f))
			if idx < 0 {
				return nil, fmt.Errorf("unknown metadata source %s", f)
			}
			sets[idx][strings.TrimSuffix(path.Base(f), ".json")] = nil
		}
	}
	for f, raw := range result {
		idx := slices.Index(directories[:], path.Dir(f))
		if idx < 0 {
			return nil, fmt.Errorf("unknown custom metadata source %s", f)
		}
		next, err := versionFile(f, raw, s.prior[f])
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f, err)
		}
		result[f] = next
		if !bytes.Equal(next, s.observed[f]) {
			sets[idx][strings.TrimSuffix(path.Base(f), ".json")] = next
		}
	}
	*ch = out
	return result, nil
}
