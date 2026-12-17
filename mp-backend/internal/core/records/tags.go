package records

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"
	"unicode"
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

func newTagKey(taken map[string]bool) string {
	var raw [4]byte
	for {
		rand.Read(raw[:])
		// Option keys must start with a letter. Keep a–f as the first digit.
		if raw[0] < 0xa0 {
			continue
		}
		if key := hex.EncodeToString(raw[:]); !taken[key] {
			return key
		}
	}
}

func (item TagOption) names() [3]string {
	return [3]string{item.Label, item.Labels["ru"], item.Labels["en"]}
}

// Use the last rune in each simple-fold cycle so indexed lookups agree with
// strings.EqualFold even for characters with more than two case variants.
func foldedTagName(label string) string {
	return strings.Map(func(r rune) rune {
		for next := unicode.SimpleFold(r); next > r; next = unicode.SimpleFold(r) {
			r = next
		}
		return r
	}, label)
}

// FindLabel also returns inactive matches, leaving assignment policy to the caller.
func (c TagCatalog) FindLabel(label string) (TagOption, bool) {
	label = strings.TrimSpace(label)
	for _, item := range c.Items {
		for _, name := range item.names() {
			if name != "" && strings.EqualFold(name, label) {
				return item, true
			}
		}
	}
	return TagOption{}, false
}

// ResolveLabels maps public tag names to unique internal selections in input
// order. New names are published together with a single catalog version change.
func (c TagCatalog) ResolveLabels(labels []string, allowCreate bool) (TagCatalog, []string, error) {
	if len(labels) > MaxTags {
		return TagCatalog{}, nil, ErrInvalid
	}
	items := slices.Clip(c.Items)
	byName := make(map[string]int, len(items))
	for i, item := range items {
		for _, name := range item.names() {
			if name != "" {
				byName[foldedTagName(name)] = i
			}
		}
	}
	// Newly added items only receive keys after validation by ReplaceTags.
	positions := make([]int, 0, len(labels))
	seen := make(map[int]bool, len(labels))
	for _, label := range labels {
		label = strings.TrimSpace(label)
		if label == "" || utf8.RuneCountInString(label) > MaxTagLabel {
			return TagCatalog{}, nil, ErrInvalid
		}
		name := foldedTagName(label)
		i, found := byName[name]
		if !found {
			if !allowCreate || len(items) >= MaxTags {
				return TagCatalog{}, nil, ErrInvalid
			}
			i = len(items)
			byName[name] = i
			items = append(items, TagOption{Label: label, Active: true})
		}
		if !seen[i] {
			seen[i] = true
			positions = append(positions, i)
		}
	}
	if len(items) != len(c.Items) {
		next, err := c.ReplaceTags(TagCatalog{Version: c.Version, Items: items})
		if err != nil {
			return TagCatalog{}, nil, err
		}
		c = next
	}
	keys := make([]string, len(positions))
	for i, position := range positions {
		keys[i] = c.Items[position].Key
	}
	return c, keys, nil
}

func (c TagCatalog) WithTag(label, locale string) (TagCatalog, error) {
	label = strings.TrimSpace(label)
	if label == "" || locale != "" && locale != "ru" && locale != "en" {
		return TagCatalog{}, ErrInvalid
	}
	if item, found := c.FindLabel(label); found {
		if !item.Active {
			return TagCatalog{}, ErrInvalid
		}
		c.Key = item.Key
		return c, nil
	}
	item := TagOption{Label: label, Active: true}
	if locale != "" {
		item.Labels = map[string]string{locale: label}
	}
	next, err := c.ReplaceTags(TagCatalog{Version: c.Version, Items: append(slices.Clip(c.Items), item)})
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
		previous[foldedTagName(item.Label)] = item.Key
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
		if old := previous[foldedTagName(item.Label)]; old != "" && item.Key != old && !supplied[old] {
			return TagCatalog{}, ErrInvalid
		}
		if item.Key == "" {
			item.Key = newTagKey(taken)
			taken[item.Key] = true
		}
		// POST accepts the displayed name in either language. Each nonempty
		// spelling must identify a single key.
		for _, label := range item.names() {
			if label == "" {
				continue
			}
			name := foldedTagName(label)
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
