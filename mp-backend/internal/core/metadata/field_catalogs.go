package metadata

import (
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/utils/jsonutil"
)

// FieldCatalogID is a namespaced UUIDv8. A preview, a queued schema plan
// and its eventual publication must all derive the same candidate digest.
func FieldCatalogID(object, field string) string {
	h := sha256.Sum256([]byte("mpcrm/field-catalog/" + object + "/" + field))
	h[6] = h[6]&15 | 0x80
	h[8] = h[8]&63 | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", h[:4], h[4:6], h[6:8], h[8:10], h[10:16])
}

func fieldCatalogKey(object, field string, used map[string]bool) string {
	// Keep an initial abbreviation together, e.g. CRMOrder -> crmOrder.
	n := 0
	for n < len(object) && object[n] >= 'A' && object[n] <= 'Z' {
		if n > 0 && n+1 < len(object) && object[n+1] >= 'a' && object[n+1] <= 'z' {
			break
		}
		n++
	}
	base := strings.ToLower(object[:n]) + object[n:] + strings.ToUpper(field[:min(1, len(field))]) + field[min(1, len(field)):]
	key := base[:min(len(base), maxIdentifierBytes)]
	for i := 2; used[key]; i++ {
		suffix := strconv.Itoa(i)
		key = base[:min(len(base), maxIdentifierBytes-len(suffix))] + suffix
	}
	if used != nil {
		used[key] = true
	}
	return key
}

func fieldCatalogName(object, field string) string {
	left, right := []rune(object), []rune(field)
	// Reserve room for both captions in a name of at most 128 code points.
	left = left[:min(len(left), 125-min(len(right), 63))]
	right = right[:min(len(right), 125-len(left))]
	return string(left) + " · " + string(right)
}

// NewFieldCatalog takes an initial copy of field and object captions.
// Subsequent caption changes do not rename a separately managed catalog.
func NewFieldCatalog(object, field string, obj Object, used map[string]bool) (string, OptionCatalog) {
	f := obj.Fields[field]
	var title, caption string
	_ = json.Unmarshal(obj.Settings["label"], &title)
	_ = json.Unmarshal(f.Settings["label"], &caption)
	title = cmp.Or(strings.TrimSpace(title), object)
	caption = cmp.Or(strings.TrimSpace(caption), field)
	list := OptionCatalog{Key: fieldCatalogKey(object, field, used), Name: fieldCatalogName(title, caption), Options: slices.Clone(f.Settings["options"])}
	if list.Options == nil {
		list.Options = json.RawMessage("[]")
	}
	var translations map[string]Translation
	if json.Unmarshal(obj.Settings["translations"], &translations) == nil {
		for lang, text := range translations {
			if lang != "ru" && lang != "en" {
				continue
			}
			name := fieldCatalogName(cmp.Or(strings.TrimSpace(text.Label), title), cmp.Or(strings.TrimSpace(text.Fields[field]), caption))
			if name != list.Name {
				if list.Names == nil {
					list.Names = map[string]string{}
				}
				list.Names[lang] = name
			}
		}
	}
	return FieldCatalogID(object, field), list
}

func (c *Catalog) catalogUsage() map[string]int {
	uses := map[string]int{}
	for _, binding := range c.sharedOptions {
		uses[binding.id]++
	}
	return uses
}

// UnnamedFieldCatalogs finds the placeholders produced when an embedded
// list had no caption. Only a sole consumer provides an unambiguous title.
// Preserve the original UUID, options and every explicitly authored name.
func (c *Catalog) UnnamedFieldCatalogs() map[string]OptionCatalog {
	uses := c.catalogUsage()
	used := map[string]bool{}
	for _, list := range c.definitions.OptionCatalogs {
		used[list.Key] = true
	}
	var updates map[string]OptionCatalog
	for _, object := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		obj := c.definitions.Objects[object]
		for _, field := range slices.Sorted(maps.Keys(obj.Fields)) {
			id := c.OptionSource(object, field)
			list, ok := c.definitions.OptionCatalogs[id]
			if !ok || uses[id] != 1 || list.Key != "" || list.Name != id[:8] || len(list.Names) != 0 {
				continue
			}
			_, named := NewFieldCatalog(object, field, obj, used)
			named.Options = list.Options
			if updates == nil {
				updates = map[string]OptionCatalog{}
			}
			updates[id] = named
		}
	}
	return updates
}

// InlineChoiceObjects identifies custom sources still requiring a one-time
// conversion. Other types can have inline text suggestions of their own.
func (c *Catalog) InlineChoiceObjects() []string {
	var out []string
	for object, obj := range c.definitions.Objects {
		for field, f := range obj.Fields {
			if (f.Type == "enum" || f.Type == "multi_enum") && c.OptionSource(object, field) == "" {
				out = append(out, object)
				break
			}
		}
	}
	slices.Sort(out)
	return out
}

// SplitInlineCatalogs rewrites private copies of minimal object documents
// after protection filtering. Both files enter the same publication journal.
func (c *Catalog) SplitInlineCatalogs(objects, catalogs map[string]json.RawMessage) error {
	used := map[string]bool{}
	for _, list := range c.definitions.OptionCatalogs {
		used[list.Key] = true
	}
	for id, raw := range catalogs {
		list, err := decodeCatalog(id, raw)
		if err != nil {
			return err
		}
		used[list.Key] = true
	}
	uses := c.catalogUsage()
	for _, object := range slices.Sorted(maps.Keys(objects)) {
		if objects[object] == nil {
			continue
		}
		doc, err := parseSourceDocument(objects[object])
		if err != nil {
			return err
		}
		var obj Object
		if err = decodeSource(doc, &obj); err != nil {
			return err
		}
		fields, _ := doc["fields"].(document)
		changed := false
		for _, field := range slices.Sorted(maps.Keys(obj.Fields)) {
			f := obj.Fields[field]
			if f.Type != "enum" && f.Type != "multi_enum" {
				continue
			}
			var source struct{ CatalogID string }
			if raw := f.Settings["optionSource"]; raw != nil {
				if err = json.Unmarshal(raw, &source); err != nil {
					return err
				}
			}
			id := source.CatalogID
			if id != "" && f.Settings["options"] == nil {
				continue
			}
			var list OptionCatalog
			if id == "" {
				id, list = NewFieldCatalog(object, field, obj, used)
				if _, exists := c.definitions.OptionCatalogs[id]; exists {
					return fmt.Errorf("occupied field catalog UUID for %s.%s", object, field)
				}
			} else {
				list = c.definitions.OptionCatalogs[id]
				if c.OptionSource(object, field) != id || c.IsFactoryCatalog(id) || uses[id] != 1 || !appendsPipelineOptions(obj, field, list.Options) {
					return AtObjectSource(object, AtSourcePath(SourcePointer("fields", field, "settings", "options"), ErrInvalidChange))
				}
				list.Options = f.Settings["options"]
			}
			if _, exists := catalogs[id]; exists {
				return fmt.Errorf("conflicting field catalog %s", id)
			}
			catalogs[id], err = json.Marshal(list)
			if err != nil {
				return err
			}
			def := fields[field].(document)
			settings, _ := def["settings"].(document)
			if settings == nil {
				settings = document{}
				def["settings"] = settings
			}
			delete(settings, "options")
			settings["optionSource"] = document{"kind": "catalog", "catalogId": id}
			changed = true
		}
		if changed {
			objects[object], err = json.Marshal(doc)
			if err != nil {
				return err
			}
		}
	}
	return nil
}

// A pipeline can append a stage or selector in the same save as its graph.
// Reordering, relabeling and deleting existing options belong to the editor.
func appendsPipelineOptions(obj Object, field string, prior json.RawMessage) bool {
	var graph struct{ Field, Selector string }
	if json.Unmarshal(obj.Settings["pipeline"], &graph) != nil || field != graph.Field && field != graph.Selector {
		return false
	}
	before, _ := jsonutil.ParseValue(prior)
	after, _ := jsonutil.ParseValue(obj.Fields[field].Settings["options"])
	old, ok := before.([]any)
	next, _ := after.([]any)
	return ok && len(next) > len(old) && reflect.DeepEqual(old, next[:len(old)])
}
