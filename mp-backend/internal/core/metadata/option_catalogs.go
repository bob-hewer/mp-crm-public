package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"mpcrm/internal/utils/jsonutil"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/records/identity"
)

// Unlike authored choice lists, the shared tag catalog lives in the record
// store. Its contents can grow without republishing every object definition.
const TagCatalogID = "74ee848e-e020-4665-89d1-eadb94fbc477"

func installTags(object *Object, types map[string]FieldType) error {
	if !types["multi_enum"].Collection {
		return nil
	}
	if existing, ok := object.Fields["tags"]; ok && !tagSource(existing) {
		return AtSourcePath(SourcePointer("fields", "tags"), InvalidSetting("reserved_field", nil, fmt.Errorf("tags is a system field")))
	}
	object.Fields["tags"] = Field{Type: "multi_enum", Settings: map[string]json.RawMessage{
		"optionSource":       json.RawMessage(`{"kind":"catalog","catalogId":"` + TagCatalogID + `"}`),
		"allowCustomOptions": json.RawMessage("true"),
		"presentation":       json.RawMessage(`{"list":false,"layoutEditor":false,"copyable":false}`),
	}}
	return nil
}

func tagSource(field Field) bool {
	if field.Type != "multi_enum" || field.Settings["optionSource"] == nil {
		return false
	}
	var source struct{ CatalogID string }
	return json.Unmarshal(field.Settings["optionSource"], &source) == nil && source.CatalogID == TagCatalogID
}

func (c *Catalog) TagField(object string) string { return c.recordFields[object].tagField }

const CatalogDirectory = "definition/catalogs"

func ValidCatalogID(id string) bool { return id != TagCatalogID && identity.Valid(id) }

type OptionCatalog struct {
	Name    string          `json:"name"`
	Options json.RawMessage `json:"options"`
}

func cloneCatalogs(source map[string]OptionCatalog) map[string]OptionCatalog {
	result := maps.Clone(source)
	for id, catalog := range result {
		catalog.Options = slices.Clone(catalog.Options)
		result[id] = catalog
	}
	return result
}

func decodeCatalog(id string, raw []byte) (OptionCatalog, error) {
	var catalog OptionCatalog
	if !ValidCatalogID(id) {
		return catalog, fmt.Errorf("invalid catalog UUID")
	}
	doc, err := parseSourceDocument(raw)
	if err != nil {
		return catalog, err
	}
	if err = decodeSource(doc, &catalog); err != nil {
		return catalog, err
	}
	catalog.Name = strings.TrimSpace(catalog.Name)
	return catalog, nil
}

// Resolve each field against the installation-wide directory. Object
// definitions hold only the UUID, so changing a consumer cannot edit its list.
func (c *Catalog) bindOptionCatalogs() error {
	lists := map[string]json.RawMessage{TagCatalogID: json.RawMessage("[]")}
	for _, id := range slices.Sorted(maps.Keys(c.definitions.OptionCatalogs)) {
		list := c.definitions.OptionCatalogs[id]
		if !ValidCatalogID(id) || strings.TrimSpace(list.Name) == "" || utf8.RuneCountInString(list.Name) > 128 || strings.ContainsRune(list.Name, 0) {
			return fmt.Errorf("invalid catalog identifier or name for %s", id)
		}
		options, err := jsonutil.ParseValue(list.Options)
		if err == nil {
			err = validateStructuredSetting(SettingDefinition{Kind: "optionList"}, options)
		}
		if err != nil {
			return &SourceFileError{File: CatalogDirectory + "/" + id + ".json", Err: prefixSourcePath("/options", err)}
		}
		lists[id] = list.Options
	}
	objects := slices.Sorted(c.RecordObjects())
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
			if source.CatalogID == TagCatalogID && c.TagField(object) != key {
				return AtObjectSource(object, fmt.Errorf("reserved system tag catalog reference on %s", key))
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
	return nil
}
