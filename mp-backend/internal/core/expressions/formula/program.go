package formula

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

type Program struct {
	Version      int          `json:"version"`
	Result       string       `json:"result"`
	Dependencies []string     `json:"dependencies"`
	Root         *Instruction `json:"root"`
}

// Instruction is the transport projection of a checked tree. It is never
// accepted back from a client for evaluation or for generating SQL.
type Instruction struct {
	Op    string         `json:"op"`
	Value string         `json:"value,omitempty"`
	Path  string         `json:"path,omitempty"`
	Name  string         `json:"name,omitempty"`
	Args  []*Instruction `json:"args,omitempty"`
}

func instruction(f *Formula) *Instruction {
	n := &Instruction{Op: f.Op, Name: f.Name, Value: f.Number, Path: f.Field}
	if f.Op == "source" {
		n.Path = f.Source
	}
	if f.Left != nil {
		n.Args = []*Instruction{instruction(f.Left), instruction(f.Right)}
	}
	for _, a := range f.Args {
		n.Args = append(n.Args, instruction(a))
	}
	return n
}

// Bind each path once, in source order. The caller supplies kinds from
// authorized metadata, never from the current (possibly empty) row.
func Compile(text string, kindOf func(string) (string, error)) (*Program, error) {
	if len(text) > MaxBytes || strings.TrimSpace(text) == "" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, ErrInvalid
	}
	p := &Program{Version: 1, Dependencies: []string{}}
	kinds := map[string]string{}
	var bindingErr error
	bind := func(key string) (string, error) {
		if k, ok := kinds[key]; ok {
			return k, nil
		}
		if kindOf == nil {
			return "", ErrInvalid
		}
		k, err := kindOf(key)
		if err == nil && k == "" {
			err = ErrInvalid
		}
		if err != nil {
			bindingErr = err
			return "", err
		}
		kinds[key] = k
		p.Dependencies = append(p.Dependencies, key)
		return k, nil
	}
	// A complete expression has priority. Only a text field in a sequence
	// of direct insertions can turn an arithmetic-looking line into a label.
	var nodes int
	if !strings.Contains(text, "{{") {
		f, err := parseBody(text, &nodes, true)
		if err == nil {
			kind, err := f.ResultKind(bind)
			// Unresolved references cannot become text. Retrying them as a template
			// would repeatedly compile a failing chain of field dependencies.
			if bindingErr != nil {
				return nil, bindingErr
			}
			if err == nil {
				if strings.HasSuffix(kind, "[]") {
					return nil, ErrInvalid
				}
				p.Root, p.Result = instruction(f), kind
				return p, nil
			}
			if strings.ContainsAny(text, "()") || f.Op == "field" || f.Op == "source" {
				return nil, err
			}
		}
	}
	if err := p.compileTemplate(text, bind); err != nil {
		return nil, err
	}
	return p, nil
}

// Block and field delimiters can be adjacent, e.g. {{{qty} * {price}}}.
// Consume the closing brace of an inner field before looking for a block end.
func blockEnd(s string) int {
	for i := 2; i < len(s); i++ {
		switch s[i] {
		case '{':
			end := strings.IndexByte(s[i:], '}')
			if end < 0 || !formulaTag.MatchString(s[i:i+end+1]) {
				return -1
			}
			i += end
		case '}':
			if strings.HasPrefix(s[i:], "}}") {
				return i + 2
			}
			return -1
		}
	}
	return -1
}

var formulaTag = regexp.MustCompile(`^\{` + PathToken + `\}$`)
var functionStart = regexp.MustCompile(`[a-zA-Z_][a-zA-Z_0-9]*\s*\(`)
var literalText = regexp.MustCompile(`[^0-9+*/().,^%<>=!\s-]`)

func (p *Program) compileTemplate(s string, bind func(string) (string, error)) error {
	root := &Instruction{Op: "template"}
	nodes := 1
	literal, block, textField, call := false, false, false, false
	for len(s) > 0 {
		if nodes >= MaxNodes {
			return ErrInvalid
		}
		if s[0] == '}' {
			return ErrInvalid
		}
		if s[0] != '{' {
			end := strings.IndexAny(s, "{}")
			if end < 0 {
				end = len(s)
			}
			value := s[:end]
			literal = literal || literalText.MatchString(value)
			call = call || functionStart.MatchString(value)
			root.Args = append(root.Args, &Instruction{Op: "text", Value: value})
			nodes++
			s = s[end:]
			continue
		}
		isBlock := strings.HasPrefix(s, "{{")
		end := strings.IndexByte(s, '}') + 1
		if isBlock {
			end = blockEnd(s)
			block = true
		}
		if end <= 0 {
			return ErrInvalid
		}
		body := s[:end]
		if isBlock {
			body = body[2 : end-2]
		}
		f, err := parseBody(body, &nodes, true)
		if err != nil {
			return err
		}
		kind, err := f.ResultKind(bind)
		if err != nil {
			return err
		}
		if strings.HasSuffix(kind, "[]") {
			return ErrInvalid
		}
		if end == len(s) && len(root.Args) == 0 {
			p.Root, p.Result = instruction(f), kind
			return nil
		}
		textField = textField || kind == "text"
		root.Args = append(root.Args, instruction(f))
		s = s[end:]
	}
	// A broken numeric formula must not silently become a text result.
	if !block && (call || !literal && !textField) {
		return ErrInvalid
	}
	p.Root, p.Result = root, "text"
	return nil
}

// Clone isolates callers of a metadata view from the published program.
func (p *Program) Clone() *Program {
	copy := *p
	copy.Dependencies = append([]string{}, p.Dependencies...)
	copy.Root = p.Root.clone()
	return &copy
}
func (n *Instruction) clone() *Instruction {
	copy := *n
	if n.Args != nil {
		copy.Args = make([]*Instruction, len(n.Args))
		for i, a := range n.Args {
			copy.Args[i] = a.clone()
		}
	}
	return &copy
}
