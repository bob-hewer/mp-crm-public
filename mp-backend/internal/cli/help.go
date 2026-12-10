package cli

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode"

	"mpcrm/internal/protocol"
)

// Help renders metadata in a stable order and preserves example argument boundaries.
func Help(c *protocol.Catalog, name string) string {
	var out strings.Builder
	bin := c.CLI().Name
	if name == "" {
		fmt.Fprintf(&out, "%s\n\nUsage: %s [global flags] COMMAND [flags]\n\nCommands:\n", c.CLI().Summary, bin)
		for _, key := range c.Names() {
			cmd, _ := c.Command(key)
			fmt.Fprintf(&out, "  %-14s %s\n", key, cmd.Summary)
		}
		fmt.Fprintf(&out, "  %-14s %s\n", "help [COMMAND]", "Show help")
		fmt.Fprintln(&out, "\nGlobal flags:")
		writeFlags(&out, c.Globals())
		fmt.Fprintln(&out, "  -h, --help  Show help")
		return out.String()
	}
	cmd, ok := c.Command(name)
	if !ok {
		return ""
	}
	fmt.Fprintf(&out, "%s\n\nUsage: %s [global flags] %s [flags]\n", cmd.Summary, bin, name)
	if cmd.Description != "" {
		fmt.Fprintf(&out, "\n%s\n", cmd.Description)
	}
	fmt.Fprintln(&out, "\nFlags:")
	writeFlags(&out, cmd.Params)
	fmt.Fprintln(&out, "  -h, --help  Show help")
	if len(cmd.Events) > 0 {
		fmt.Fprintln(&out, "\nEvents:")
		for _, key := range slices.Sorted(maps.Keys(cmd.Events)) {
			fmt.Fprintf(&out, "  %s  %s\n", key, describe(cmd.Events[key].Schema))
		}
	}
	if cmd.Result != nil {
		fmt.Fprintf(&out, "\nResult:\n  %s\n", describe(cmd.Result.Schema))
	}
	if len(cmd.Examples) > 0 {
		fmt.Fprintln(&out, "\nExamples:")
		for _, example := range cmd.Examples {
			args := []string{bin}
			for _, arg := range example.Argv {
				args = append(args, quoteArg(arg))
			}
			fmt.Fprintf(&out, "  %s\n    %s\n", strings.Join(args, " "), example.Description)
		}
	}
	return out.String()
}

func writeFlags(out *strings.Builder, fields map[string]protocol.Field) {
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		field := fields[name]
		label := strings.Join(field.CLI.Flags, ", ")
		if field.CLI.Metavar != "" {
			label += " " + field.CLI.Metavar
		}
		fmt.Fprintf(out, "  %s  %s (%s)\n", label, field.CLI.Description, describe(field))
	}
}

func describe(field protocol.Field) string {
	desc := []string{field.Type}
	switch field.Type {
	case "object":
		var members []string
		for _, key := range slices.Sorted(maps.Keys(field.Properties)) {
			members = append(members, key+": "+describe(field.Properties[key]))
		}
		desc[0] = "{" + strings.Join(members, ", ") + "}"
	case "array":
		desc[0] = "[" + describe(*field.Items) + "]"
	}
	if field.Required {
		desc = append(desc, "required")
	}
	if field.Default != nil {
		raw, _ := json.Marshal(field.Default)
		desc = append(desc, "default "+string(raw))
	}
	if field.Min != nil {
		desc = append(desc, fmt.Sprintf("min %d", *field.Min))
	}
	if field.Max != nil {
		desc = append(desc, fmt.Sprintf("max %d", *field.Max))
	}
	if field.MinLength != nil {
		desc = append(desc, fmt.Sprintf("minimum length %d", *field.MinLength))
	}
	if len(field.Enum) > 0 {
		raw, _ := json.Marshal(field.Enum)
		desc = append(desc, "one of "+string(raw))
	}
	return strings.Join(desc, "; ")
}

func quoteArg(arg string) string {
	if arg != "" && strings.IndexFunc(arg, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune("-_./=", r)
	}) == -1 {
		return arg
	}
	return "'" + strings.ReplaceAll(arg, "'", "'\\''") + "'"
}
