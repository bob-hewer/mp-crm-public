package metadata

import "errors"

// These errors identify publication failures which callers may safely present
// without including source values, filesystem paths or database diagnostics.
var (
	ErrInvalidChange    = errors.New("invalid metadata change")
	ErrChangeForbidden  = errors.New("protected metadata change")
	ErrRevisionConflict = errors.New("metadata revision changed")
)
