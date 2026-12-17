package metadata

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/records/identity"
)

// TaskFieldScopes is a display preference. Callers must still filter both the
// projected field and its destination by the current reader's permissions.
func (c *Catalog) TaskFieldScopes() map[string]string {
	return maps.Clone(c.taskFieldScopes)
}

func (c *Catalog) compileTaskFieldScopes(object string, raw json.RawMessage) error {
	if object != "Task" || !c.ObjectSetting(object, "/settings/taskFieldScopes").Editable {
		return ErrChangeForbidden
	}
	var scopes map[string]string
	if err := json.Unmarshal(raw, &scopes); err != nil || scopes == nil {
		return expectedSettingType("object", errors.New("expected task field scopes"))
	}
	for _, key := range slices.Sorted(maps.Keys(scopes)) {
		f := c.definitions.Objects[object].Fields[key]
		if !c.listedFieldAccess(object, key).Open || !c.FieldUse(object, key).Visible || f.Inactive() || string(f.Settings["hidden"]) == "true" {
			return AtSourcePath(SourcePointer(key), InvalidSetting("invalid_field", nil, errors.New("expected an active custom task field")))
		}
		scope := scopes[key]
		if scope == "all" {
			continue
		}
		kind, id, _ := strings.Cut(scope, ":")
		if scope != "inbox" && !((kind == "list" || kind == "board") && identity.Valid(id)) &&
			!(kind == "crm" && ValidObjectKey(id)) {
			return AtSourcePath(SourcePointer(key), InvalidSetting("invalid_choice", nil, errors.New("invalid task field scope")))
		}
		var rules map[string]json.RawMessage
		_ = json.Unmarshal(f.Settings["rules"], &rules)
		if string(f.Settings["required"]) == "true" || rules["required"] != nil {
			return AtSourcePath(SourcePointer(key), InvalidSetting("invalid_choice", nil, errors.New("required task fields must be available everywhere")))
		}
	}
	c.taskFieldScopes = scopes
	return nil
}
