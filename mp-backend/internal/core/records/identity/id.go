// Package identity validates canonical record UUIDs shared by data and metadata.
package identity

import "regexp"

var idPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func Valid(id string) bool {
	return idPattern.MatchString(id) && id != "00000000-0000-0000-0000-000000000000"
}
