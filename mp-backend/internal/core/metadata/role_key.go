package metadata

// ValidRoleKey recognizes persistent role keys in ACL files. The four names
// below belong to the previous file format and would be ambiguous on import.
func ValidRoleKey(key string) bool {
	switch key {
	case "grants", "ownerField", "groupField", "actions":
		return false
	default:
		return validIdentifier(key, fieldTypeName)
	}
}
