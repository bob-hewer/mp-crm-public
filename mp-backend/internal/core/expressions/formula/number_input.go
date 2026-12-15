package formula

import "strconv"

// Reserved inputs cannot collide with an authored field path.
const (
	NumberInput     = "$number"
	NumberTextInput = "$numberText"
)

type NumberTag struct {
	Tag, Field string
	Start      int64
	Digits     int
}

func (n NumberTag) Width() string { return strconv.Itoa(n.Digits) }

func (n NumberTag) bind(node *Instruction) bool {
	if node.Op == "field" && node.Path == n.Tag {
		node.Op, node.Name, node.Path = "numerator", n.Field, NumberInput
		if node.Value != "" {
			node.Path = NumberTextInput
		}
		return true
	}
	found := false
	for _, child := range node.Args {
		if n.bind(child) {
			found = true
		}
	}
	return found
}
