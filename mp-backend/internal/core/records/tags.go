package records

import (
	"encoding/json"
	"maps"
	"strconv"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
)

const (
	MaxTags            = 1000
	MaxTagLabel        = 128
	MaxTagDescription  = 1000
	MaxTagCatalogBytes = 1 << 20
)

type TagOption struct {
	Key         string            `json:"key"`
	Label       string            `json:"label"`
	Labels      map[string]string `json:"labels,omitempty"`
	Icon        string            `json:"icon,omitempty"`
	Color       string            `json:"color"`
	Active      bool              `json:"active"`
	Description string            `json:"description,omitempty"`
}

type TagCatalog struct {
	Version int64       `json:"version"`
	Items   []TagOption `json:"items"`
	Key     string      `json:"key,omitempty"` // The option selected by a card, never persisted.
}

func optionKey(label, prefix string, taken map[string]bool) string {
	// Generate only on creation. A later translation or rename must not
	// change a stored selection or an API client's filter.
	alphabet := [...]string{"a", "b", "v", "g", "d", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t", "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "yu", "ya"}
	var key strings.Builder
	space := false
	for _, r := range strings.ToLower(label) {
		var part string
		switch {
		case r >= 'а' && r <= 'я':
			part = alphabet[r-'а']
		case r == 'ё':
			part = "yo"
		case r >= 'a' && r <= 'z' || r >= '0' && r <= '9':
			part = string(r)
		default:
			space = true
			continue
		}
		if part == "" {
			continue
		}
		if space && key.Len() != 0 {
			key.WriteByte('_')
		}
		space = false
		key.WriteString(part)
	}
	base := key.String()
	if base == "" {
		base = prefix
	} else if base[0] >= '0' && base[0] <= '9' {
		base = prefix + "_" + base
	}
	for n := 1; ; n++ {
		suffix := ""
		if n > 1 {
			suffix = "_" + strconv.Itoa(n)
		}
		candidate := strings.TrimRight(base[:min(len(base), 63-len(suffix))], "_") + suffix
		if !taken[candidate] {
			return candidate
		}
	}
}

func (c TagCatalog) WithTag(label, locale string) (TagCatalog, error) {
	label = strings.TrimSpace(label)
	if label == "" || locale != "" && locale != "ru" && locale != "en" {
		return TagCatalog{}, ErrInvalid
	}
	for _, item := range c.Items {
		if strings.EqualFold(item.Label, label) || strings.EqualFold(item.Labels["ru"], label) || strings.EqualFold(item.Labels["en"], label) {
			if !item.Active {
				return TagCatalog{}, ErrInvalid
			}
			c.Key = item.Key
			return c, nil
		}
	}
	item := TagOption{Label: label, Active: true}
	if locale != "" {
		item.Labels = map[string]string{locale: label}
	}
	next, err := c.ReplaceTags(TagCatalog{Version: c.Version, Items: append(c.Items, item)})
	if err == nil {
		next.Key = next.Items[len(next.Items)-1].Key
	}
	return next, err
}

// Reserve explicit and previously published keys before generating any new
// ones. Reordering the input must never give a new item a removed item's key.
func (c TagCatalog) ReplaceTags(input TagCatalog) (TagCatalog, error) {
	if input.Version != c.Version {
		return TagCatalog{}, ErrVersionConflict
	}
	if len(input.Items) > MaxTags {
		return TagCatalog{}, ErrInvalid
	}
	taken := map[string]bool{}
	previous := map[string]string{}
	for _, item := range c.Items {
		taken[item.Key] = true
		previous[strings.ToLower(item.Label)] = item.Key
	}
	supplied := map[string]bool{}
	for _, item := range input.Items {
		if item.Key != "" {
			if !fieldtypes.ValidOption(item.Key) || supplied[item.Key] {
				return TagCatalog{}, ErrInvalid
			}
			taken[item.Key] = true
			supplied[item.Key] = true
		}
	}
	names := map[string]string{}
	result := TagCatalog{Version: c.Version + 1, Items: make([]TagOption, 0, len(input.Items))}
	for _, item := range input.Items {
		item.Label = strings.TrimSpace(item.Label)
		item.Description = strings.TrimSpace(item.Description)
		item.Labels = maps.Clone(item.Labels)
		for lang, label := range item.Labels {
			item.Labels[lang] = strings.TrimSpace(label)
		}
		if item.Label == "" || utf8.RuneCountInString(item.Label) > MaxTagLabel || utf8.RuneCountInString(item.Description) > MaxTagDescription ||
			strings.ContainsRune(item.Label, 0) || strings.ContainsRune(item.Description, 0) {
			return TagCatalog{}, ErrInvalid
		}
		if item.Color == "" {
			item.Color = "neutral"
		}
		if !fieldtypes.ValidOptionColor(item.Color) || !fieldtypes.ValidOptionIcon(item.Icon) || !fieldtypes.ValidOptionLabels(item.Labels, MaxTagLabel) {
			return TagCatalog{}, ErrInvalid
		}
		if old := previous[strings.ToLower(item.Label)]; old != "" && item.Key != old && !supplied[old] {
			return TagCatalog{}, ErrInvalid
		}
		if item.Key == "" {
			item.Key = optionKey(item.Label, "tag", taken)
			taken[item.Key] = true
		}
		// POST accepts the displayed name in either language. Each nonempty
		// spelling must identify a single key.
		for _, label := range []string{item.Label, item.Labels["ru"], item.Labels["en"]} {
			if label == "" {
				continue
			}
			name := strings.ToLower(label)
			if key := names[name]; key != "" && key != item.Key {
				return TagCatalog{}, ErrInvalid
			}
			names[name] = item.Key
		}
		result.Items = append(result.Items, item)
	}
	// Keep the entire list editable through the same bounded settings request.
	if raw, err := json.Marshal(result); err != nil || len(raw) > MaxTagCatalogBytes {
		return TagCatalog{}, ErrInvalid
	}
	return result, nil
}
