package publication

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

func (s sources) publicationInputs() (*metadata.Catalog, Changes, error) {
	changes, err := s.sourceUpgrades()
	if err != nil {
		return nil, Changes{}, err
	}
	if changes.count() == 0 {
		if err := s.repair(); err != nil {
			return nil, Changes{}, err
		}
		changes, err = s.normalizeSource()
		if err != nil {
			return nil, Changes{}, err
		}
	}
	c, err := s.candidate(changes)
	if err != nil {
		return nil, Changes{}, err
	}
	inline := c.InlineChoiceObjects()
	unnamed := c.UnnamedFieldCatalogs()
	if len(inline) == 0 && len(unnamed) == 0 {
		return c, changes, nil
	}
	// Preserve the complete accepted document, including sparse overrides,
	// repairs and any earlier upgrade staged for the same object.
	objects := map[string]json.RawMessage{}
	for _, name := range inline {
		file := "definition/objects/" + name + ".json"
		raw := changes.Objects[name]
		if raw == nil {
			raw = s.overlay[file]
		}
		if raw == nil {
			raw = s.observed[file]
		}
		if raw == nil {
			return nil, Changes{}, fmt.Errorf("missing inline choice source for %s", name)
		}
		objects[name] = raw
	}
	if changes.Catalogs == nil {
		changes.Catalogs = map[string]json.RawMessage{}
	}
	for id, catalog := range unnamed {
		file := metadata.CatalogDirectory + "/" + id + ".json"
		if !bytes.Equal(s.prior[file], s.observed[file]) {
			return nil, Changes{}, metadata.ErrRevisionConflict
		}
		changes.Catalogs[id], err = json.Marshal(catalog)
		if err != nil {
			return nil, Changes{}, err
		}
	}
	if err := c.SplitInlineCatalogs(objects, changes.Catalogs); err != nil {
		return nil, Changes{}, err
	}
	if changes.Objects == nil {
		changes.Objects = map[string]json.RawMessage{}
	}
	for name, raw := range objects {
		changes.Objects[name] = raw
	}
	c, err = s.candidate(changes)
	if err == nil && len(c.InlineChoiceObjects()) != 0 {
		err = fmt.Errorf("unable to detach all inline choice catalogs")
	}
	return c, changes, err
}

// Use only the accepted sources. An object can contain both a retired tag
// relation and embedded choice lists, so stage its replacement just once.
func (s sources) sourceUpgrades() (Changes, error) {
	const prefix = "definition/objects/"
	ch := Changes{Objects: map[string]json.RawMessage{}, ACL: map[string]json.RawMessage{}, Catalogs: map[string]json.RawMessage{}}
	// The old factory always materialized an ACL for TaskTag. The schema
	// migrator independently verifies the old bindings and empty tables.
	tags := s.prior[metadata.ObjectACLPath("TaskTag")] != nil && s.prior[prefix+"TaskTag.json"] == nil
	if tags {
		ch.ACL["TaskTag"] = nil
	}
	removeTag := false
	for file, raw := range s.prior {
		if !strings.HasPrefix(file, prefix) || !tags && !bytes.Contains(raw, []byte(`"optionCatalogs"`)) {
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(file, prefix), ".json")
		doc, err := jsonutil.ParseObject(raw)
		if err != nil {
			return Changes{}, err
		}
		settings, _ := doc["settings"].(map[string]any)
		embedded, hasLists := settings["optionCatalogs"]
		relations, _ := doc["relations"].(map[string]any)
		link, _ := relations["tags"].(map[string]any)
		targets, _ := link["targets"].([]any)
		membership := tags && len(targets) == 1 && targets[0] == "Tag"
		if !membership && !hasLists {
			continue
		}
		if !bytes.Equal(raw, s.observed[file]) {
			return Changes{}, metadata.ErrRevisionConflict
		}
		if hasLists {
			if err := s.moveCatalogs(embedded, ch.Catalogs); err != nil {
				return Changes{}, err
			}
			delete(settings, "optionCatalogs")
			if len(settings) == 0 {
				delete(doc, "settings")
			}
		}
		if membership {
			removeTag = true
			fields, _ := doc["fields"].(map[string]any)
			delete(fields, "tags")
			delete(relations, "tags")
			if len(relations) == 0 {
				delete(doc, "relations")
			}
		}
		ch.Objects[name], err = json.Marshal(doc)
		if err != nil {
			return Changes{}, err
		}
	}
	if removeTag {
		if !bytes.Equal(s.prior[prefix+"Tag.json"], s.observed[prefix+"Tag.json"]) {
			return Changes{}, metadata.ErrRevisionConflict
		}
		ch.Objects["Tag"] = nil
		ch.ACL["Tag"] = nil
	}
	for key := range ch.ACL {
		file := metadata.ObjectACLPath(key)
		if !bytes.Equal(s.observed[file], s.prior[file]) {
			return Changes{}, metadata.ErrRevisionConflict
		}
	}
	return ch, nil
}

func (s sources) moveCatalogs(embedded any, catalogs map[string]json.RawMessage) error {
	lists, ok := embedded.(map[string]any)
	if !ok {
		return fmt.Errorf("invalid accepted option catalogs")
	}
	for id, options := range lists {
		if !metadata.ValidCatalogID(id) {
			return fmt.Errorf("invalid accepted catalog UUID")
		}
		file := metadata.CatalogDirectory + "/" + id + ".json"
		if catalogs[id] != nil || s.prior[file] != nil || s.observed[file] != nil {
			return fmt.Errorf("%w: existing catalog source %s", metadata.ErrRevisionConflict, file)
		}
		// Old lists had no name. Avoid exposing option labels in the title.
		raw, err := json.Marshal(map[string]any{"name": id[:8], "options": options})
		if err != nil {
			return err
		}
		catalogs[id] = raw
	}
	return nil
}
