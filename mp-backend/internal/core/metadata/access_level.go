package metadata

import (
	"encoding/json"
	"fmt"
)

// AccessLevel is an explicit exception on a field or attribute. Absence of
// the key means inheritance; it is distinct from an explicit grant of all.
type AccessLevel string

const (
	AccessAll   AccessLevel = "all"
	AccessOwn   AccessLevel = "own"
	AccessGroup AccessLevel = "group"
	AccessNone  AccessLevel = "none"
)

func (level AccessLevel) Valid() bool {
	switch level {
	case AccessAll, AccessOwn, AccessGroup, AccessNone:
		return true
	}
	return false
}

// Existing file ACLs and legacy SQL policies stored binary exceptions.
func parseAccessLevel(value any) (AccessLevel, bool) {
	switch value := value.(type) {
	case bool:
		if value {
			return AccessAll, true
		}
		return AccessNone, true
	case string:
		level := AccessLevel(value)
		return level, level.Valid()
	default:
		return "", false
	}
}

func (level *AccessLevel) UnmarshalJSON(raw []byte) error {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	parsed, ok := parseAccessLevel(value)
	if !ok {
		return fmt.Errorf("invalid access level %s", raw)
	}
	*level = parsed
	return nil
}

// An exception narrows the rows that already passed the parent grant. In
// particular, "all" at attribute level cannot reopen a denied field.
func (level AccessLevel) allows(matched RowScopes) bool {
	return level == AccessAll || matched&matchingScopes(string(level)) != 0
}

func (p ObjectACL) supportsScope(scope string) bool {
	switch scope {
	case "own", "all":
		return true
	case "group":
		return p.GroupField != ""
	}
	return false
}

func (p ObjectACL) supportsLevel(level AccessLevel) bool {
	return level == AccessNone || p.supportsScope(string(level))
}
