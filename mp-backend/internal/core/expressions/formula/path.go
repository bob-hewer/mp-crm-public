// Package formula parses and type-checks expressions and templates without
// a record store. Callers provide field kinds from their own catalog.
package formula

import (
	"errors"
	"regexp"
	"strings"
)

var ErrInvalid = errors.New("invalid formula")

const (
	MaxHops  = 2
	MaxBytes = 16 << 10
	MaxDepth = 10
	MaxNodes = 64
)

const PathToken = `(?:\$source\.)?[a-zA-Z][a-zA-Z0-9]*(?::[A-Z][a-zA-Z0-9]*)?(?:\.[a-z][a-zA-Z0-9]*(?::[A-Z][a-zA-Z0-9]*)?)*`

var pathPattern = regexp.MustCompile(`^[a-z][a-zA-Z0-9]{0,127}(?::[A-Z][a-zA-Z0-9]{0,127})?(?:\.[a-z][a-zA-Z0-9]{0,127}(?::[A-Z][a-zA-Z0-9]{0,127})?)*$`)

func ValidPath(path string) bool {
	return strings.Count(path, ".") <= MaxHops && pathPattern.MatchString(path)
}
