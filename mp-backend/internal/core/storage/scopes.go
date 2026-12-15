package storage

import "strings"

func KeyScope(purpose, op string) string { return "storage:" + purpose + ":" + op }
func ValidKeyScope(scope string) bool {
	name, rest, ok := strings.Cut(scope, ":")
	if !ok || name != "storage" {
		return false
	}
	purpose, op, ok := strings.Cut(rest, ":")
	return ok && ValidPurpose(purpose) && (op == "read" || op == "write")
}

// TransferPermission describes an immutable file operation. Uploads require
// create, downloads require read. Key scopes further restrict those grants.
func TransferPermission(purpose, operation string) (action, scope string, ok bool) {
	if !ValidPurpose(purpose) {
		return "", "", false
	}
	switch operation {
	case "read":
		action = "read"
	case "write":
		action = "create"
	default:
		return "", "", false
	}
	return action, KeyScope(purpose, operation), true
}
