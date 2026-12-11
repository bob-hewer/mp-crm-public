package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions/formula"
)

type fieldProgram struct {
	path    string
	program *formula.Program
}

// Read only authored settings. Generated instructions belong to this immutable
// catalog revision and are never accepted as definition inputs.
func expressionSource(f Field) (source, path string, err error) {
	if raw := f.Settings["expressionTemplate"]; raw != nil {
		var t struct{ Source *string }
		path = "/settings/expressionTemplate/source"
		if err = json.Unmarshal(raw, &t); err != nil || t.Source == nil {
			return "", "", err
		}
		return *t.Source, path, nil
	}
	if raw := f.Settings["formula"]; raw != nil {
		var setting struct {
			Enabled    bool
			Expression json.RawMessage
		}
		if err = json.Unmarshal(raw, &setting); err != nil || !setting.Enabled {
			return "", "", err
		}
		path = "/settings/formula/expression"
		if json.Unmarshal(setting.Expression, &source) == nil {
			return source, path, nil
		}
		var tagged struct{ Source string }
		err = json.Unmarshal(setting.Expression, &tagged)
		return tagged.Source, path + "/source", err
	}
	return "", "", nil
}

func (c *Catalog) compileExpressions() error {
	c.programs = make(map[relationKey]fieldProgram)
	visiting := map[relationKey]bool{}
	var bind func(string, string) (string, error)
	bind = func(object, key string) (string, error) {
		ref := relationKey{object, key}
		if compiled, ok := c.programs[ref]; ok {
			return compiled.program.Result, nil
		}
		if visiting[ref] {
			return "", fmt.Errorf("circular expression dependency at %s.%s", object, key)
		}
		f := c.definitions.Objects[object].Fields[key]
		text, path, err := expressionSource(f)
		if err != nil || path == "" {
			return "", err
		}
		visiting[ref] = true
		defer delete(visiting, ref)
		program, err := formula.Compile(text, func(name string) (string, error) {
			// A saved field has a single root. The picker-only $source binding
			// has no meaning in a published field definition.
			if !formula.ValidPath(name) {
				return "", formula.ErrInvalid
			}
			attr, err := c.resolveFieldPath(object, name, false, bind)
			if err == formula.ErrInvalid {
				attr, err = c.resolveFieldPath(object, name, true, bind)
			}
			return attr.Kind, err
		})
		if err != nil {
			if _, ok := ObjectChangeIssue(err); ok {
				return "", err
			}
			return "", AtObjectSource(object, AtSourcePath(wireRule(key, path), InvalidSetting("invalid_expression", nil, err)))
		}
		c.programs[ref] = fieldProgram{path, program}
		return program.Result, nil
	}
	for _, object := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		for _, field := range c.recordFields[object].keys {
			if _, err := bind(object, field); err != nil {
				return err
			}
		}
	}
	return nil
}

// Manager projections must never reveal a hidden source via dependencies or
// text literals. This check is independent of permission to read record data.
func (c *Catalog) managerProgram(object, key string) *formula.Program {
	entry, ok := c.programs[relationKey{object, key}]
	if !ok || !c.FieldSetting(object, key, entry.path).Visible {
		return nil
	}
	if strings.HasPrefix(entry.path, "/settings/formula/") && !c.FieldSetting(object, key, "/settings/formula/enabled").Visible {
		return nil
	}
	return entry.program.Clone()
}
