// Package resources contains factory definitions shipped with the Go backend.
package resources

import (
	"embed"
	"io/fs"
)

// Only factory definitions are embedded. Local overrides never enter the binary.
//
//go:generate go run ../tools/generalacl -root metadata
//go:embed metadata/definition metadata/protection metadata/acl
var definitions embed.FS

// The publisher can reuse a compiled factory snapshot for the lifetime of
// this service. A filesystem supplied by an operator or a test can change.
type embeddedFactory struct{ fs.FS }

func (embeddedFactory) ImmutableMetadata() {}

func Factory() fs.FS {
	factory, err := fs.Sub(definitions, "metadata")
	if err != nil {
		panic(err)
	} // constant embedded directory
	return embeddedFactory{factory}
}
