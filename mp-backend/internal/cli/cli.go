// Package cli interprets the embedded catalog without contacting the application.
package cli

import (
	"encoding/json"
	"fmt"
	"strings"

	"mpcrm/internal/protocol"
)

// Invocation contains canonical names and normalized scalar values.
type Invocation struct {
	Command         string
	Globals, Params map[string]any
	Help            bool
}

func Parse(c *protocol.Catalog, args []string) (Invocation, error) {
	var in Invocation
	globals := c.Globals()
	globalValues, globalHelp, rest, err := readFlags(globals, args)
	if err != nil {
		return in, err
	}

	in.Help = globalHelp || len(rest) == 0
	if len(rest) > 0 && rest[0] == "help" {
		in.Help = true
		rest = rest[1:]
		if len(rest) > 1 {
			return in, fmt.Errorf("help expects at most one command")
		}
	}
	var command protocol.Command
	if len(rest) > 0 {
		in.Command, rest = rest[0], rest[1:]
		var ok bool
		command, ok = c.Command(in.Command)
		if !ok {
			return in, fmt.Errorf("unknown command %q", in.Command)
		}
		values, help, extra, err := readFlags(command.Params, rest)
		if err != nil {
			return in, err
		}
		if len(extra) > 0 {
			return in, fmt.Errorf("unexpected argument %q", extra[0])
		}
		in.Help = in.Help || help
		in.Params, err = normalize(command.Params, values, in.Help)
		if err != nil {
			return in, err
		}
	}
	in.Globals, err = normalize(globals, globalValues, in.Help)
	if err != nil {
		return in, err
	}
	if !in.Help && command.Execution == "local" && in.Globals["output"] != "text" {
		return in, fmt.Errorf("%s requires text output", in.Command)
	}
	return in, nil
}

// Help may omit required arguments. Explicit values still have to be valid.
func normalize(fields map[string]protocol.Field, values map[string]any, help bool) (map[string]any, error) {
	if help {
		for name, field := range fields {
			field.Required = false
			fields[name] = field
		}
	}
	return protocol.Normalize(fields, values)
}

// readFlags stops at the first positional argument. A value consumed by a
// string or integer option is always data, even if it looks like another flag.
func readFlags(fields map[string]protocol.Field, args []string) (map[string]any, bool, []string, error) {
	aliases := make(map[string]string)
	for name, field := range fields {
		for _, alias := range field.CLI.Flags {
			aliases[alias] = name
		}
	}
	values := make(map[string]any)
	help := false
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		arg := args[0]
		args = args[1:]
		if arg == "--help" || arg == "-h" {
			help = true
			continue
		}
		option, value, assigned := strings.Cut(arg, "=")
		name, ok := aliases[option]
		if !ok {
			return nil, false, nil, fmt.Errorf("unknown flag %q", option)
		}
		if _, ok := values[name]; ok {
			return nil, false, nil, fmt.Errorf("parameter %q was supplied more than once", name)
		}
		field := fields[name]
		if field.Type == "boolean" {
			switch {
			case !assigned || value == "true":
				values[name] = true
			case value == "false":
				values[name] = false
			default:
				return nil, false, nil, fmt.Errorf("%s expects true or false", option)
			}
			continue
		}
		if !assigned {
			if len(args) == 0 {
				return nil, false, nil, fmt.Errorf("%s requires a value", option)
			}
			value, args = args[0], args[1:]
		}
		if field.Type == "integer" {
			values[name] = json.Number(value)
		} else {
			values[name] = value
		}
	}
	return values, help, args, nil
}
