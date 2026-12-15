package metadata

import (
	"encoding/json"
	"maps"
	"reflect"

	"mpcrm/internal/utils/jsonutil"
)

// CustomOptionCatalog is the structural check shared by the editor schema
// and card publication. The live record and field grants are checked in SQL.
func (c *Catalog) CustomOptionCatalog(object, field string) string {
	id := c.OptionSource(object, field)
	f := c.definitions.Objects[object].Fields[field]
	if !ValidCatalogID(id) || c.IsFactoryCatalog(id) || c.pipelineCatalogs[id] || f.Type != "enum" && f.Type != "multi_enum" ||
		string(f.Settings["allowCustomOptions"]) != "true" || !c.FieldSetting(object, field, "/settings/options").Visible ||
		!c.FieldSetting(object, field, "/settings/allowCustomOptions").Visible ||
		!c.FieldSetting(object, field, "/settings/optionSource").Visible {
		return ""
	}
	return id
}

// CatalogOptionsEdit keeps all identity and caption properties of the
// existing catalog. Only a separate manager command may alter those.
func (c *Catalog) CatalogOptionsEdit(id string, options json.RawMessage) (json.RawMessage, error) {
	list, ok := c.definitions.OptionCatalogs[id]
	if !ok || c.IsFactoryCatalog(id) {
		return nil, ErrChangeForbidden
	}
	list.Options = options
	raw, err := json.Marshal(list)
	if err != nil {
		return nil, ErrInvalidChange
	}
	if err := c.ValidateCatalogEdit(id, raw); err != nil {
		return nil, err
	}
	return raw, nil
}

// A field grant authorizes only the precise option list computed from the
// previous snapshot. All other definitions and permissions must be identical.
func (c *Catalog) OnlyCatalogOptionsChanged(prior *Catalog, id string, options json.RawMessage) bool {
	if prior == nil || !c.HasSameACLOverrides(prior) || len(c.initializedRoles) != 0 {
		return false
	}
	current, exists := c.definitions.OptionCatalogs[id]
	expected, err := jsonutil.ParseValue(options)
	if !exists || err != nil {
		return false
	}
	actual, err := jsonutil.ParseValue(current.Options)
	if err != nil || !reflect.DeepEqual(expected, actual) {
		return false
	}
	defs := c.definitions
	defs.OptionCatalogs = maps.Clone(defs.OptionCatalogs)
	current.Options = prior.definitions.OptionCatalogs[id].Options
	defs.OptionCatalogs[id] = current
	return reflect.DeepEqual(defs, prior.definitions)
}
