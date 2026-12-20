package publication

import (
	"encoding/json"

	"mpcrm/internal/core/metadata"
)

// Stage ordinary, editable inverse declarations in the same source journal
// as the owner. Existing links are already in the owner's FK or edge table.
func (s sources) completeInverses(c, previous *metadata.Catalog, changes *Changes) (*metadata.Catalog, error) {
	documents := map[string]map[string]any{}
	err := c.ApplyInverseFields(previous, func(target string) (map[string]any, error) {
		if doc := documents[target]; doc != nil {
			return doc, nil
		}
		doc, err := s.objectSource(target, *changes)
		if err != nil {
			return nil, err
		}
		documents[target] = doc
		return doc, nil
	})
	if err != nil {
		return nil, err
	}
	if len(documents) == 0 {
		return c, nil
	}
	if changes.Objects == nil {
		changes.Objects = map[string]json.RawMessage{}
	}
	for object, doc := range documents {
		raw, err := json.Marshal(doc)
		if err != nil {
			return nil, err
		}
		changes.Objects[object] = raw
	}
	return s.candidate(*changes)
}

func (s sources) objectSource(target string, changes Changes) (map[string]any, error) {
	file := "definition/objects/" + target + ".json"
	raw, changed := changes.Objects[target]
	if !changed {
		raw = s.overlay[file]
		if raw == nil {
			raw = s.observed[file]
		}
	}
	if raw == nil {
		return map[string]any{}, nil
	}
	doc, _, _, err := metadata.DecodeSourceFile(file, raw)
	return doc, err
}
