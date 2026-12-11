package cli

import (
	"maps"
	"slices"
)

type CLIInfo struct {
	Name    string
	Summary string
}

type FlagSpec struct {
	Flags       []string
	Metavar     string
	Description string
}

type Field struct {
	Type      string
	Required  bool
	Default   any
	Enum      []any
	Min       *int64
	Max       *int64
	MinLength *int64
	CLI       *FlagSpec
}

type Example struct {
	Argv        []string
	Description string
}

type CommandSpec struct {
	Execution           string
	Summary             string
	OperandUsage        string
	Description         string
	Params              map[string]Field
	Examples            []Example
	AllowDuringShutdown bool
}

func (r *commands) Version() int { return 2 }
func (r *commands) CLI() CLIInfo {
	return CLIInfo{Name: "mpcrm", Summary: "Manage the MP CRM application"}
}
func (r *commands) Names() []string           { return slices.Sorted(maps.Keys(r.entries)) }
func (r *commands) Globals() map[string]Field { return cloneFields(r.globals) }
func (r *commands) Command(name string) (CommandSpec, bool) {
	def, ok := r.entries[name]
	if !ok {
		return CommandSpec{}, false
	}
	cmd := *def
	cmd.Params = cloneFields(cmd.Params)
	cmd.Examples = slices.Clone(cmd.Examples)
	for i, example := range cmd.Examples {
		cmd.Examples[i].Argv = slices.Clone(example.Argv)
	}
	return cmd, true
}

func cloneFields(fields map[string]Field) map[string]Field {
	out := maps.Clone(fields)
	for name, f := range fields {
		out[name] = f.clone()
	}
	return out
}

func copyPtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func (f Field) clone() Field {
	f.Min = copyPtr(f.Min)
	f.Max = copyPtr(f.Max)
	f.MinLength = copyPtr(f.MinLength)
	f.Enum = slices.Clone(f.Enum)
	f.CLI = copyPtr(f.CLI)
	if f.CLI != nil {
		f.CLI.Flags = slices.Clone(f.CLI.Flags)
	}
	return f
}
