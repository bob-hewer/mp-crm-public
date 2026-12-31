package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/utils/jsonutil"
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
		"presentation":       json.RawMessage(`{"copyable":false}`),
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

var catalogKey = regexp.MustCompile(`^[a-z][a-zA-Z0-9_]{0,127}$`)

func ValidCatalogKey(key string) bool { return catalogKey.MatchString(key) }

func ValidCatalogName(name string) bool {
	return strings.TrimSpace(name) != "" && utf8.RuneCountInString(name) <= 128 && !strings.ContainsRune(name, 0)
}

func ValidCatalogTranslation(lang, name string) bool {
	return (lang == "ru" || lang == "en") && ValidCatalogName(name)
}

type OptionCatalog struct {
	Key     string            `json:"key,omitempty"`
	Name    string            `json:"name"`
	Names   map[string]string `json:"names,omitempty"`
	Options json.RawMessage   `json:"options"`
}

type optionBinding struct {
	id      string
	options json.RawMessage
}

// OptionSource returns the UUID bound by the compiler, including archived
// consumers whose stored values are still available on restoration.
func (c *Catalog) OptionSource(object, field string) string {
	return c.sharedOptions[relationKey{object, field}].id
}

func cloneCatalogs(source map[string]OptionCatalog) map[string]OptionCatalog {
	result := maps.Clone(source)
	for id, catalog := range result {
		catalog.Names = maps.Clone(catalog.Names)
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

// Imports and earlier installations may lack a catalog key or use icon and
// color spellings predating the palette. A manager can preserve such values
// on the same option, but cannot introduce them on a new one.
func (c *Catalog) ValidateCatalogEdit(id string, raw json.RawMessage) error {
	if c.readOnlyCatalog(id) {
		return ErrChangeForbidden
	}
	list, err := decodeCatalog(id, raw)
	prior, exists := c.definitions.OptionCatalogs[id]
	if err != nil || list.Key == "" && (!exists || prior.Key != "") {
		return ErrInvalidChange
	}
	if c.IsFactoryCatalog(id) && !prior.sameIdentity(list) {
		return ErrChangeForbidden
	}
	if id == priorityCatalogID {
		if !list.HasActiveOption("normal") {
			return ErrInvalidChange
		}
	}
	type appearance struct{ Key, Color, Icon string }
	var items []json.RawMessage
	previous := map[string]appearance{}
	if exists {
		if json.Unmarshal(prior.Options, &items) != nil {
			return ErrInvalidChange
		}
		for _, raw := range items {
			var item appearance
			if json.Unmarshal(raw, &item) == nil {
				previous[item.Key] = item
			}
		}
	}
	if json.Unmarshal(list.Options, &items) != nil {
		return ErrInvalidChange
	}
	for _, raw := range items {
		var item appearance
		if json.Unmarshal(raw, &item) != nil {
			continue // String options have no appearance. The compiler checks the complete shape.
		}
		old := previous[item.Key]
		if item.Color != old.Color && !fieldtypes.ValidOptionColor(item.Color) ||
			item.Icon != old.Icon && !fieldtypes.ValidOptionIcon(item.Icon) {
			return ErrInvalidChange
		}
	}
	return nil
}

// Resolve each field against the installation-wide directory. Object
// definitions hold only the UUID, so changing a consumer cannot edit its list.
func (c *Catalog) bindOptionCatalogs() error {
	lists := map[string]json.RawMessage{TagCatalogID: json.RawMessage("[]")}
	keys := map[string]bool{"tags": true}
	for _, id := range slices.Sorted(maps.Keys(c.definitions.OptionCatalogs)) {
		list := c.definitions.OptionCatalogs[id]
		if id == priorityCatalogID && !list.HasActiveOption("normal") {
			return fmt.Errorf("%w: priority requires the active normal option", ErrInvalidChange)
		}
		if !ValidCatalogID(id) || !ValidCatalogName(list.Name) {
			return fmt.Errorf("invalid catalog identifier or name for %s", id)
		}
		if list.Key != "" {
			if !ValidCatalogKey(list.Key) || keys[list.Key] {
				return fmt.Errorf("invalid or duplicate catalog key for %s", id)
			}
			keys[list.Key] = true
		}
		for lang, name := range list.Names {
			if !ValidCatalogTranslation(lang, name) {
				return fmt.Errorf("invalid localized catalog name for %s", id)
			}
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
	// All consumers of a pipeline's stage or selector catalog share the
	// same restriction, including fields on other objects.
	c.pipelineCatalogs = map[string]bool{}
	objects := slices.Sorted(c.RecordObjects())
	for _, object := range objects {
		var pipeline struct{ Field, Selector string }
		raw := c.definitions.Objects[object].Settings["pipeline"]
		invalidPipeline := raw != nil && json.Unmarshal(raw, &pipeline) != nil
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
				c.sharedOptions = map[relationKey]optionBinding{}
			}
			c.sharedOptions[relationKey{object, key}] = optionBinding{source.CatalogID, lists[source.CatalogID]}
			if invalidPipeline || pipeline.Field == key || pipeline.Selector == key {
				c.pipelineCatalogs[source.CatalogID] = true
			}
		}
	}
	return nil
}
