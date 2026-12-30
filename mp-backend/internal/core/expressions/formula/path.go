// Package formula parses and type-checks expressions and templates without
// a record store. Callers provide field kinds from their own catalog.
package formula

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
)

var ErrInvalid = errors.New("invalid formula")

const (
	MaxHops  = 2
	MaxBytes = 16 << 10
	MaxDepth = 10
	MaxNodes = 64
)

const PathToken = `(?:\$source\.)?[a-zA-Z][a-zA-Z0-9]*(?::[A-Z][a-zA-Z0-9]*)?(?:\.(?:[a-z][a-zA-Z0-9]*(?::[A-Z][a-zA-Z0-9]*)?|[0-9]+))*`

var pathPattern = regexp.MustCompile(`^[a-z][a-zA-Z0-9]{0,127}(?::[A-Z][a-zA-Z0-9]{0,127})?(?:\.[a-z][a-zA-Z0-9]{0,127}(?::[A-Z][a-zA-Z0-9]{0,127})?)*$`)

func ValidPath(path string) bool {
	_, _, _, ok := PathParts(path)
	return ok
}

// PathParts removes the sole optional zero-based index. Its position
// identifies the link it qualifies and does not consume a relationship hop.
func PathParts(path string) (parts []string, indexedHop, index int, ok bool) {
	if strings.Count(path, ".") > MaxHops+1 {
		return
	}
	parts = strings.Split(path, ".")
	indexedHop = -1
	for i, part := range parts {
		if part == "" || part[0] < '0' || part[0] > '9' {
			continue
		}
		n, err := strconv.ParseUint(part, 10, 31)
		if err != nil || i == 0 || i == len(parts)-1 || len(part) > 1 && part[0] == '0' {
			return
		}
		indexedHop, index = i-1, int(n)
		parts = append(parts[:i], parts[i+1:]...)
		path = strings.Join(parts, ".")
		break
	}
	ok = len(parts) <= MaxHops+1 && pathPattern.MatchString(path)
	return
}
