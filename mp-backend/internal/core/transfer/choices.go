package transfer

import "strings"

// Choices contains only explicit decisions. Both import modes use the nearest
// ancestor, so an explicit replacement survives a change to its parent.
type Choices map[string]string

func (c Choices) Keep(path string) bool {
	for path != "" {
		if value, ok := c[path]; ok {
			return value == "keep"
		}
		at := strings.LastIndexByte(path, '/')
		if at < 0 {
			break
		}
		path = path[:at]
	}
	return false
}

type Difference struct {
	Path     string       `json:"path"`
	Label    string       `json:"label"`
	Kind     string       `json:"kind"`
	Children []Difference `json:"children,omitempty"`
}

type Losses struct {
	Objects []string            `json:"objects"`
	Fields  []string            `json:"fields"`
	Records map[string][]string `json:"records"`
}
