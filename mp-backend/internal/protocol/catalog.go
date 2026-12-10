package protocol

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
)

type CLIInfo struct {
	Name    string `json:"name" presence:"required"`
	Summary string `json:"summary" presence:"required"`
}

type FlagSpec struct {
	Flags       []string `json:"flags" presence:"required"`
	Metavar     string   `json:"metavar,omitempty"`
	Description string   `json:"description" presence:"required"`
}

type Field struct {
	Type       string           `json:"type" presence:"required"`
	Required   bool             `json:"required,omitempty"`
	Default    any              `json:"default,omitempty"`
	Enum       []any            `json:"enum,omitempty"`
	Min        *int64           `json:"min,omitempty"`
	Max        *int64           `json:"max,omitempty"`
	MinLength  *int64           `json:"minLength,omitempty"`
	Properties map[string]Field `json:"properties,omitempty"`
	Items      *Field           `json:"items,omitempty"`
	CLI        *FlagSpec        `json:"cli,omitempty"`
}
type Example struct {
	Argv        []string `json:"argv" presence:"required"`
	Description string   `json:"description" presence:"required"`
}
type Message struct {
	Schema   Field   `json:"schema" presence:"required"`
	Text     *string `json:"text,omitempty"`
	template []segment
}
type Command struct {
	Execution           string             `json:"execution" presence:"required"`
	Summary             string             `json:"summary" presence:"required"`
	Description         string             `json:"description" presence:"required"`
	Params              map[string]Field   `json:"params" presence:"required"`
	Events              map[string]Message `json:"events,omitempty"`
	Result              *Message           `json:"result,omitempty"`
	Examples            []Example          `json:"examples,omitempty"`
	AllowDuringShutdown bool               `json:"allowDuringShutdown,omitempty"`
}
type catalogFile struct {
	Version  int                `json:"protocolVersion" presence:"required"`
	CLI      CLIInfo            `json:"cli" presence:"required"`
	Globals  map[string]Field   `json:"globals" presence:"required"`
	Commands map[string]Command `json:"commands" presence:"required"`
}

type Catalog struct{ data catalogFile }

func Load(raw []byte) (*Catalog, error) {
	if len(raw) > maxCatalogBytes {
		return nil, fmt.Errorf("catalog exceeds %d bytes", maxCatalogBytes)
	}
	tree, err := parseJSON(raw)
	if err != nil {
		return nil, err
	}
	var file catalogFile
	if err := decodeTree(raw, tree, &file, true); err != nil {
		return nil, fmt.Errorf("catalog: %w", err)
	}
	if file.Version < 1 || strings.TrimSpace(file.CLI.Name) == "" || strings.TrimSpace(file.CLI.Summary) == "" {
		return nil, errors.New("expected a positive protocolVersion and nonempty CLI name and summary")
	}
	root := tree.(map[string]any)
	reserved := map[string]bool{"-h": true, "--help": true}
	if err = checkInputs(file.Globals, root["globals"], reserved); err != nil {
		return nil, fmt.Errorf("globals: %w", err)
	}
	commands := root["commands"].(map[string]any)
	for name, cmd := range file.Commands {
		if !validName.MatchString(name) || name == "help" {
			return nil, fmt.Errorf("invalid or reserved command name %q", name)
		}
		if err := cmd.check(commands[name].(map[string]any), reserved); err != nil {
			return nil, fmt.Errorf("command %s: %w", name, err)
		}
		file.Commands[name] = cmd
	}
	return &Catalog{file}, nil
}

var validName = regexp.MustCompile(`^[[:alpha:]_][[:alnum:]_.-]*$`)
var validFlag = regexp.MustCompile(`^(--[[:alnum:]][[:alnum:]_-]*|-[[:alnum:]])$`)

func (c *Command) check(raw map[string]any, globals map[string]bool) error {
	if strings.TrimSpace(c.Summary) == "" {
		return errors.New("empty summary")
	}
	if err := checkInputs(c.Params, raw["params"], maps.Clone(globals)); err != nil {
		return fmt.Errorf("params: %w", err)
	}
	for _, example := range c.Examples {
		if len(example.Argv) == 0 {
			return errors.New("example argv must include a command")
		}
	}
	switch c.Execution {
	case "local":
		if c.Events != nil || c.Result != nil || raw["allowDuringShutdown"] != nil {
			return errors.New("local commands cannot define RPC events, result or shutdown policy")
		}
	case "remote":
		if c.Result == nil {
			return errors.New("remote command requires a result schema")
		}
		if err := c.Result.check(raw["result"]); err != nil {
			return fmt.Errorf("result: %w", err)
		}
		for name, event := range c.Events {
			if !validName.MatchString(name) {
				return fmt.Errorf("invalid event name %q", name)
			}
			if err := event.check(raw["events"].(map[string]any)[name]); err != nil {
				return fmt.Errorf("event %s: %w", name, err)
			}
			c.Events[name] = event
		}
	default:
		return fmt.Errorf("unknown execution mode %q", c.Execution)
	}
	return nil
}

func checkInputs(fields map[string]Field, raw any, used map[string]bool) error {
	for name, field := range fields {
		if !validName.MatchString(name) {
			return fmt.Errorf("invalid parameter name %q", name)
		}
		if err := field.check(raw.(map[string]any)[name], inputField); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		if len(field.CLI.Flags) == 0 {
			return fmt.Errorf("%s: expected one or more flags", name)
		}
		for _, flag := range field.CLI.Flags {
			if !validFlag.MatchString(flag) || used[flag] {
				return fmt.Errorf("%s: invalid or conflicting flag %q", name, flag)
			}
			used[flag] = true
		}
		fields[name] = field
	}
	return nil
}

func (c *Catalog) Version() int              { return c.data.Version }
func (c *Catalog) CLI() CLIInfo              { return c.data.CLI }
func (c *Catalog) Names() []string           { return slices.Sorted(maps.Keys(c.data.Commands)) }
func (c *Catalog) Globals() map[string]Field { return cloneFields(c.data.Globals) }
func (c *Catalog) Command(name string) (Command, bool) {
	cmd, ok := c.data.Commands[name]
	if !ok {
		return Command{}, false
	}
	cmd.Params = cloneFields(cmd.Params)
	cmd.Events = maps.Clone(cmd.Events)
	for name, event := range cmd.Events {
		cmd.Events[name] = event.clone()
	}
	if cmd.Result != nil {
		msg := cmd.Result.clone()
		cmd.Result = &msg
	}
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
	f.Properties = cloneFields(f.Properties)
	if f.Items != nil {
		item := f.Items.clone()
		f.Items = &item
	}
	return f
}
func (m Message) clone() Message {
	m.Schema = m.Schema.clone()
	m.Text = copyPtr(m.Text)
	return m
}
