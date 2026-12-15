package records

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	MaxTags            = 1000
	MaxTagLabel        = 128
	MaxTagDescription  = 1000
	MaxTagCatalogBytes = 1 << 20
)

type TagOption struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Color       string `json:"color"`
	Active      bool   `json:"active"`
	Description string `json:"description,omitempty"`
}

type TagCatalog struct {
	Version int64       `json:"version"`
	Items   []TagOption `json:"items"`
	Key     string      `json:"key,omitempty"` // The option selected by a card, never persisted.
}

var tagColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}$`)

func tagKey(label string, taken map[string]bool) string {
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
		base = "tag"
	} else if base[0] >= '0' && base[0] <= '9' {
		base = "tag_" + base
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

func (c TagCatalog) WithTag(label string) (TagCatalog, error) {
	label = strings.TrimSpace(label)
	for _, item := range c.Items {
		if strings.EqualFold(item.Label, label) {
			if !item.Active {
				return TagCatalog{}, ErrInvalid
			}
			c.Key = item.Key
			return c, nil
		}
	}
	next, err := c.ReplaceTags(TagCatalog{Version: c.Version, Items: append(c.Items, TagOption{Label: label, Active: true})})
	if err == nil {
		next.Key = next.Items[len(next.Items)-1].Key
	}
	return next, err
}

// Require all existing keys, including inactive ones. Without this invariant
// changing the catalog could silently detach or repurpose selections.
func (c TagCatalog) ReplaceTags(input TagCatalog) (TagCatalog, error) {
	if input.Version != c.Version {
		return TagCatalog{}, ErrVersionConflict
	}
	if len(input.Items) > MaxTags {
		return TagCatalog{}, ErrInvalid
	}
	taken := map[string]bool{}
	remaining := map[string]bool{}
	for _, item := range c.Items {
		taken[item.Key] = true
		remaining[item.Key] = true
	}
	names := map[string]bool{}
	result := TagCatalog{Version: c.Version + 1, Items: make([]TagOption, 0, len(input.Items))}
	for _, item := range input.Items {
		item.Label = strings.TrimSpace(item.Label)
		item.Description = strings.TrimSpace(item.Description)
		name := strings.ToLower(item.Label)
		if name == "" || names[name] || utf8.RuneCountInString(item.Label) > MaxTagLabel || utf8.RuneCountInString(item.Description) > MaxTagDescription ||
			strings.ContainsRune(item.Label, 0) || strings.ContainsRune(item.Description, 0) {
			return TagCatalog{}, ErrInvalid
		}
		names[name] = true
		if item.Color == "" {
			item.Color = "#64748b"
		}
		if !tagColor.MatchString(item.Color) {
			return TagCatalog{}, ErrInvalid
		}
		if item.Key == "" {
			item.Key = tagKey(item.Label, taken)
			taken[item.Key] = true
		} else if remaining[item.Key] {
			delete(remaining, item.Key)
		} else {
			return TagCatalog{}, ErrInvalid
		}
		result.Items = append(result.Items, item)
	}
	if len(remaining) != 0 {
		return TagCatalog{}, ErrInvalid
	}
	// Keep the entire list editable through the same bounded settings request.
	if raw, err := json.Marshal(result); err != nil || len(raw) > MaxTagCatalogBytes {
		return TagCatalog{}, ErrInvalid
	}
	return result, nil
}
