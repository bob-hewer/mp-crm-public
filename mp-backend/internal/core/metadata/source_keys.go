package metadata

// ValidFieldTypeKey recognizes a field type name in source and journal files.
func ValidFieldTypeKey(key string) bool { return validIdentifier(key, fieldTypeName) }

// ValidResourceKey recognizes a resource name in an administration or file ACL.
func ValidResourceKey(key string) bool { return validIdentifier(key, fieldName) }
