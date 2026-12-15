package records

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
)

type OptionRequest struct {
	Source               QuerySource
	Field, Label, Locale string
}

type CreatedOption struct {
	Key       string          `json:"key"`
	CatalogID string          `json:"catalogId"`
	Revision  string          `json:"revision"`
	Options   json.RawMessage `json:"options"`
}

// PrepareOption only appends. Keep the original raw items, including string
// shorthand, inactive options, presentation details, ordering and stable IDs.
func PrepareOption(c *metadata.Catalog, input OptionRequest) (CreatedOption, error) {
	object, field := input.Source.Object, input.Field
	id := c.CustomOptionCatalog(object, field)
	if id == "" {
		return CreatedOption{}, ErrForbidden
	}
	label := strings.TrimSpace(input.Label)
	if label == "" || strings.ContainsRune(label, 0) || utf8.RuneCountInString(label) > fieldtypes.MaxOptionLabel ||
		input.Locale != "" && input.Locale != "ru" && input.Locale != "en" {
		return CreatedOption{}, ErrInvalid
	}
	f, _, ok := c.RecordField(object, field)
	var items []json.RawMessage
	if !ok || json.Unmarshal(f.Settings["options"], &items) != nil {
		return CreatedOption{}, ErrUnavailable
	}
	result := CreatedOption{CatalogID: id, Options: f.Settings["options"]}
	taken := map[string]bool{}
	for _, raw := range items {
		var item struct {
			Key, Label string
			Labels     map[string]string
			Active     *bool
		}
		if json.Unmarshal(raw, &item.Key) == nil {
			item.Label = item.Key
		} else if json.Unmarshal(raw, &item) != nil {
			return CreatedOption{}, ErrUnavailable
		}
		taken[item.Key] = true
		if strings.EqualFold(item.Label, label) || strings.EqualFold(item.Labels["ru"], label) || strings.EqualFold(item.Labels["en"], label) {
			if item.Active != nil && !*item.Active || result.Key != "" {
				return CreatedOption{}, ErrInvalid
			}
			result.Key = item.Key
		}
	}
	if result.Key != "" {
		result.Revision = c.Digest()
		return result, nil
	}
	if len(items) >= 1000 {
		return CreatedOption{}, ErrInvalid
	}
	result.Key = optionKey(label, "option", taken)
	item := map[string]any{"key": result.Key, "label": label, "active": true}
	if input.Locale != "" {
		item["labels"] = map[string]string{input.Locale: label}
	}
	raw, err := json.Marshal(item)
	if err != nil {
		return CreatedOption{}, err
	}
	result.Options, err = json.Marshal(append(items, raw))
	return result, err
}
