package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"mpcrm/internal/core/records/identity"
)

// A catalog has one authoring location and a stable identity across objects.
// Resolve references once, keeping the installation files and digest free
// of per-field copies. Selectors can only see the options of their own field.
func (c *Catalog) bindOptionCatalogs() error {
	lists := map[string]json.RawMessage{}
	owners := map[string]string{}
	objects := slices.Sorted(c.RecordObjects())
	for _, object := range objects {
		raw := c.definitions.Objects[object].Settings["optionCatalogs"]
		if raw == nil {
			continue
		}
		var authored map[string]json.RawMessage
		if err := json.Unmarshal(raw, &authored); err != nil {
			return err
		}
		for _, id := range slices.Sorted(maps.Keys(authored)) {
			if !identity.Valid(id) || lists[id] != nil {
				return AtObjectSource(object, AtSourcePath(SourcePointer("settings", "optionCatalogs", id), InvalidSetting("invalid_catalog_id", nil, fmt.Errorf("expected a unique catalog UUID"))))
			}
			lists[id] = authored[id]
			owners[id] = object
		}
	}
	for _, object := range objects {
		fields, _ := c.RecordFields(object)
		for _, key := range fields {
			f := c.definitions.Objects[object].Fields[key]
			if f.Settings["optionSource"] == nil {
				continue
			}
			var source struct{ Kind, CatalogID string }
			if err := json.Unmarshal(f.Settings["optionSource"], &source); err != nil {
				return err
			}
			if source.Kind != "catalog" {
				continue
			}
			if owner := owners[source.CatalogID]; owner != object && c.definitions.Objects[owner].Archived() {
				return archiveDependency(owner, "/settings/archived")
			}
			if lists[source.CatalogID] == nil || f.Settings["options"] != nil {
				return AtObjectSource(object, AtSourcePath(SourcePointer("fields", key, "settings", "optionSource"), InvalidSetting("invalid_option_source", nil, fmt.Errorf("expected one resolvable option catalog without inline options"))))
			}
			if c.sharedOptions == nil {
				c.sharedOptions = map[relationKey]json.RawMessage{}
			}
			c.sharedOptions[relationKey{object, key}] = lists[source.CatalogID]
		}
	}
	c.optionOwners = owners
	return nil
}

// OptionCatalogOwner resolves the authoring object for configuration transfer.
// Regular record projections expose only the options of the consuming field.
func (c *Catalog) OptionCatalogOwner(id string) string { return c.optionOwners[id] }
