package resources

import _ "embed"

//go:embed cli/protocol.json
var catalog string

// Protocol returns an independent copy of the embedded command catalog.
func Protocol() []byte { return []byte(catalog) }
