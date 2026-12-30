package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions/formula"
)

// Computation describes the validated result independently of its storage.
// Derived results infer their type. Formulas write existing typed attributes.
type Computation struct {
	Program   *formula.Program
	Numerator formula.NumberTag
	Filter    *RollupFilter
	// SettingKind is the bound calculation setting. A free expression has none.
	SettingKind string
	Stored      bool
	Mode        string
}

// MaxExpandedNodes bounds the executable tree after inlining virtual inputs.
// A chain that references each preceding expression twice grows exponentially
// even when every individual program is small and the graph is acyclic.
const MaxExpandedNodes = formula.MaxNodes * formula.MaxNodes

type fieldProgram struct {
	currency      string
	path          string
	expandedNodes int
	Computation
}

func computationUsesClock(c *Catalog, object string, program *formula.Program, seen map[relationKey]bool) bool {
	if program == nil {
		return false
	}
	if program.UsesClock() {
		return true
	}
	for _, dep := range program.Dependencies {
		attr, err := c.calculationPath(object, dep, func(depObject, depKey string) (string, error) {
			entry, ok := c.programs[relationKey{depObject, depKey}]
			if !ok {
				return "", formula.ErrInvalid
			}
			return entry.Program.Result, nil
		})
		if attr.Projection != nil {
			attr = *attr.Projection
		}
		if err != nil || attr.Attribute.Storage != "derived" {
			continue
		}
		key := relationKey{attr.Object, attr.Attribute.Field}
		if seen[key] {
			continue
		}
		entry, ok := c.programs[key]
		if !ok {
			continue
		}
		seen[key] = true
		if computationUsesClock(c, key.object, entry.Program, seen) {
			return true
		}
	}
	return false
}

func expandedNodes(n *formula.Instruction, costs map[string]int) int {
	count := 1 + costs[n.Path]
	for _, arg := range n.Args {
		count += expandedNodes(arg, costs)
	}
	return count
}

// HasComputation checks a binding without copying its executable program.
func (c *Catalog) HasComputation(object, key string) bool {
	_, ok := c.programs[relationKey{object, key}]
	return ok
}

// Computation returns a detached program for server execution. Check access to
// the result independently from permission to publish executable instructions.
func (c *Catalog) Computation(object, key string) (Computation, bool) {
	entry, ok := c.programs[relationKey{object, key}]
	if !ok {
		return Computation{}, false
	}
	result := entry.Computation
	result.Program = result.Program.Clone()
	result.Filter = result.Filter.clone()
	return result, true
}

func (c *Catalog) CalculationPath(object, path string) (FieldPath, error) {
	return c.calculationPath(object, path, func(object, key string) (string, error) {
		if entry, ok := c.programs[relationKey{object, key}]; ok {
			return entry.Program.Result, nil
		}
		return "", nil
	})
}

func (c *Catalog) calculationPath(object, path string, bind func(string, string) (string, error)) (FieldPath, error) {
	attr, err := c.resolveFieldPath(object, path, false, bind)
	if err == formula.ErrInvalid {
		return c.resolveFieldPath(object, path, true, bind)
	}
	return attr, err
}

// The declared shape carries the calculation semantics even when the
// administrator chooses another name or renderer for a field type.
const (
	LookupCalculation = "lookupCalculation"
	RollupCalculation = "rollupCalculation"
	FieldFormula      = "formula"
)

// An enabled formula owns its field's existing columns. The result codec can
// convert numeric kinds exactly, but never chooses a denomination or invents
// a collection from a scalar program.
func checkFormulaTarget(f Field, ft FieldType, kind, currency string) error {
	if f.IsCredential() || ft.Collection || ft.Relation != "" || string(f.Settings["required"]) == "true" ||
		(f.Settings["defaultValue"] != nil && string(f.Settings["defaultValue"]) != "null") {
		return formula.ErrInvalid
	}
	if f.Type == "currency" {
		var code string
		if json.Unmarshal(f.Settings["currency"], &code) != nil || code == "" || currency != "" && currency != code {
			return formula.ErrCurrencyMismatch
		}
		if !formula.NumericKind(kind) {
			return formula.ErrInvalid
		}
		return nil
	}
	if len(ft.Attributes) != 1 || ft.Attributes[0].Storage != "column" || ft.Attributes[0].Suffix != "" {
		return formula.ErrInvalid
	}
	target := ft.Attributes[0].Kind
	if target == kind || formula.NumericKind(target) && formula.NumericKind(kind) {
		return nil
	}
	return formula.ErrInvalid
}

// Lookup and Rollup are restricted forms of an expression. Validate the entire
// path before inserting it into a formula so it cannot introduce other nodes.
func calculationSource(f Field, result *Computation) (string, string, error) {
	raw := f.Settings["calculation"]
	if raw == nil {
		return expressionSource(f)
	}
	const path = "/settings/calculation/path"
	var setting struct {
		Path, Mode, Aggregate string
		Filter                json.RawMessage
	}
	if err := json.Unmarshal(raw, &setting); err != nil || !formula.ValidPath(setting.Path) {
		return "", path, formula.ErrInvalid
	}
	source := "{" + setting.Path + "}"
	switch result.SettingKind {
	case LookupCalculation:
		if !strings.Contains(setting.Path, ".") {
			return "", path, formula.ErrInvalid
		}
		if setting.Mode != "" {
			result.Mode = setting.Mode
		}
		if result.Mode != "sync" && !result.Stored {
			return "", "/settings/calculation/mode", fmt.Errorf("a captured lookup requires materialized storage")
		}
		return source, path, nil
	case RollupCalculation:
		if setting.Filter != nil {
			result.Filter = &RollupFilter{Raw: setting.Filter}
		}
		// The setting declaration restricts aggregate to a known function name.
		return strings.ToUpper(setting.Aggregate) + "(" + source + ")", path, nil
	}
	return "", path, formula.ErrInvalid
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

// FixedCurrency returns a declared currency for an amount attribute or a
// previously bound calculation. Names and suffixes alone never imply money.
func (c *Catalog) FixedCurrency(input FieldPath) string {
	if input.Projection != nil {
		input = *input.Projection
	}
	a := input.Attribute
	if a.Storage == "derived" {
		return c.programs[relationKey{input.Object, a.Field}].currency
	}
	f := c.definitions.Objects[input.Object].Fields[a.Field]
	var code string
	if f.Type == "currency" && a.Role == "value" && f.Settings["currency"] != nil {
		// Metadata has already validated this as a three-letter uppercase code.
		_ = json.Unmarshal(f.Settings["currency"], &code)
	}
	return code
}

func (c *Catalog) compileExpressions() error {
	c.programs = make(map[relationKey]fieldProgram)
	visiting := map[relationKey]bool{}
	var bind func(string, string) (string, error)
	bind = func(object, key string) (string, error) {
		ref := relationKey{object, key}
		if compiled, ok := c.programs[ref]; ok {
			return compiled.Program.Result, nil
		}
		if visiting[ref] {
			return "", fmt.Errorf("circular expression dependency at %s.%s", object, key)
		}
		f := c.definitions.Objects[object].Fields[key]
		result := Computation{Stored: string(f.Settings["materialized"]) == "true", Mode: "sync"}
		if f.Settings["calculation"] != nil {
			result.SettingKind = c.definitions.FieldTypes[f.Type].Settings["calculation"].Kind
		}
		text, path, err := calculationSource(f, &result)
		if strings.HasPrefix(path, "/settings/formula/") {
			result.SettingKind, result.Stored = FieldFormula, true
		}
		if err == nil && f.Settings["expressionTemplate"] != nil {
			result.Numerator, err = c.numberTag(object, key, f)
			if err != nil {
				path = "/settings/expressionTemplate"
			}
		}
		if path == "" && err == nil {
			if !result.Stored {
				return "", nil
			}
			path, err = "/settings/materialized", fmt.Errorf("cannot infer the stored result type without a calculation")
		}
		visiting[ref] = true
		defer delete(visiting, ref)
		var size int
		var currency string
		if err == nil {
			costs := map[string]int{}
			units := map[string]string{}
			result.Program, err = formula.CompileWithNumber(text, func(name string) (string, error) {
				attr, err := c.calculationPath(object, name, bind)
				if err == nil && result.SettingKind == LookupCalculation && attr.Index != nil {
					return "", formula.ErrInvalid
				}
				if err == nil && result.SettingKind == RollupCalculation && !strings.HasSuffix(attr.Kind, "[]") {
					return "", formula.ErrInvalid
				}
				units[name] = c.FixedCurrency(attr)
				input := attr
				if attr.Projection != nil {
					input = *attr.Projection
				}
				if input.Attribute.Storage == "derived" {
					dep := c.programs[relationKey{input.Object, input.Attribute.Field}]
					if !dep.Stored {
						costs[name] = dep.expandedNodes
					}
				}
				return attr.Kind, err
			}, result.Numerator)
			if err == nil {
				if result.Stored && computationUsesClock(c, object, result.Program, map[relationKey]bool{}) {
					err = fmt.Errorf("stored calculation cannot depend on the current time")
				}
				if err == nil {
					currency, err = result.Program.Root.FixedCurrency(func(path string) string { return units[path] })
				}
				if err == nil && result.SettingKind == FieldFormula {
					err = checkFormulaTarget(f, c.definitions.FieldTypes[f.Type], result.Program.Result, currency)
				}
				size = expandedNodes(result.Program.Root, costs)
				if err == nil && result.Filter != nil {
					member, resolveErr := c.calculationPath(object, result.Program.Root.Args[0].Path, bind)
					if resolveErr == nil {
						resolveErr = result.Filter.bind(c, member, bind, &size)
					}
					if resolveErr != nil {
						if _, ok := ObjectChangeIssue(resolveErr); ok {
							return "", resolveErr
						}
						return "", AtObjectSource(object, AtSourcePath(wireRule(key, "/settings/calculation/filter"), InvalidSetting("invalid_condition", nil, resolveErr)))
					}
				}
				if size > MaxExpandedNodes {
					err = fmt.Errorf("expanded program exceeds %d nodes", MaxExpandedNodes)
				}
			}
		}
		if err != nil {
			if _, ok := ObjectChangeIssue(err); ok {
				return "", err
			}
			return "", AtObjectSource(object, AtSourcePath(wireRule(key, path), InvalidSetting("invalid_expression", formula.DiagnosticParams(text, err), err)))
		}
		c.programs[ref] = fieldProgram{path: path, Computation: result, expandedNodes: size, currency: currency}
		return result.Program.Result, nil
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

// CalculationSourceVisible checks metadata protection before exposing source
// dependencies or instructions. Callers must also check record permissions.
func (c *Catalog) CalculationSourceVisible(object, key string) bool {
	entry, ok := c.programs[relationKey{object, key}]
	if !ok || entry.Numerator.Tag != "" || !c.FieldSetting(object, key, entry.path).Visible {
		return false
	}
	if strings.HasPrefix(entry.path, "/settings/formula/") && !c.FieldSetting(object, key, "/settings/formula/enabled").Visible {
		return false
	}
	if entry.Program.Root.Op == "call" && entry.path == "/settings/calculation/path" && !c.FieldSetting(object, key, "/settings/calculation/aggregate").Visible {
		return false
	}
	return entry.Filter == nil || c.FieldSetting(object, key, "/settings/calculation/filter").Visible
}

// VisibleProgram withholds filtered rollups because a standalone formula
// program cannot represent the member predicate.
func (c *Catalog) VisibleProgram(object, key string) *formula.Program {
	entry := c.programs[relationKey{object, key}]
	if entry.Filter != nil || !c.CalculationSourceVisible(object, key) {
		return nil
	}
	return entry.Program.Clone()
}

// CalculationIssue locates a result validation failure at the authored setting.
// Do not include an affected record's identity or values in metadata errors.
func (c *Catalog) CalculationIssue(object, key, code string, err error) error {
	entry := c.programs[relationKey{object, key}]
	return AtObjectSource(object, AtSourcePath(wireRule(key, entry.path), InvalidSetting(code, nil, err)))
}
