package records

import (
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

var generatedTagKey = regexp.MustCompile(`^[a-f][a-f0-9]{7}$`)

func TestTagKeysAndRenames(t *testing.T) {
	first, err := (TagCatalog{}).WithTag("  Оранжевый ", "ru")
	if err != nil || !generatedTagKey.MatchString(first.Key) || first.Items[0].Color != "neutral" ||
		len(first.Items[0].Labels) != 1 || first.Items[0].Labels["ru"] != "Оранжевый" {
		t.Fatal(first, err)
	}
	same, err := first.WithTag("ОРАНЖЕВЫЙ", "en")
	if err != nil || same.Key != first.Key || same.Version != first.Version || same.Items[0].Labels["en"] != "" {
		t.Fatal(same, err)
	}
	next, err := first.WithTag("oranzhevyy", "")
	if err != nil || !generatedTagKey.MatchString(next.Key) || next.Key == first.Key {
		t.Fatal(next, err)
	}
	change := TagCatalog{Version: next.Version, Items: []TagOption{next.Items[1], next.Items[0]}}
	change.Items[1].Label = "Новое имя"
	change.Items[1].Color = "#123456"
	change.Items[1].Icon = "bookmark-filled"
	change.Items[1].Labels = map[string]string{"en": "New name", "ru": "Новое имя"}
	result, err := next.ReplaceTags(change)
	if err != nil || result.Items[1].Key != first.Key || result.Items[1].Color != "#123456" || result.Items[1].Icon != "bookmark-filled" {
		t.Fatal(result, err)
	}
	if existing, err := result.WithTag("NEW NAME", "en"); err != nil || existing.Key != first.Key || existing.Version != result.Version {
		t.Fatal("localized lookup", existing, err)
	}
	if _, err = result.ReplaceTags(change); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	for _, conflict := range []string{" НоВоЕ иМЯ ", "NEW NAME"} {
		change := TagCatalog{Version: result.Version, Items: slices.Clone(result.Items)}
		change.Items[0].Label = conflict
		if _, err := result.ReplaceTags(change); !errors.Is(err, ErrInvalid) {
			t.Fatal("rename to another tag's name or translation", conflict, err)
		}
	}
	for _, invalid := range []TagOption{
		{Label: "New", Key: "1Invalid"},
		{Label: "New", Key: strings.Repeat("X", 64)},
		{Label: "New", Labels: map[string]string{"ru": strings.Repeat("я", 129)}},
		{Label: "New", Color: "red-500"},
		{Label: "New", Icon: "folder/user"},
		{Label: "New", Labels: map[string]string{"fr": "Autre"}},
		{Label: "New", Labels: map[string]string{"ru": " "}},
		{Label: "Новое имя", Key: "replacement"},
	} {
		if _, err := result.ReplaceTags(TagCatalog{Version: result.Version, Items: []TagOption{invalid}}); !errors.Is(err, ErrInvalid) {
			t.Fatal(invalid, err)
		}
	}
	long := strings.Repeat("a", MaxTagLabel)
	if english, err := (TagCatalog{}).WithTag(long, "en"); err != nil || len(english.Items[0].Labels) != 1 || english.Items[0].Labels["en"] != long {
		t.Fatal("maximum English label", english, err)
	}
	if _, err := first.WithTag("Оранжевый", "fr"); !errors.Is(err, ErrInvalid) {
		t.Fatal("unsupported locale", err)
	}
	for _, key := range []string{"inProgress", "InProgress", "IN_PROGRESS", "in-progress", "in_progress", strings.Repeat("X", 63)} {
		renamed, err := result.ReplaceTags(TagCatalog{Version: result.Version, Items: []TagOption{{Label: "Test", Key: key}}})
		if err != nil || renamed.Items[0].Key != key {
			t.Fatal(key, err)
		}
	}
	added, err := result.ReplaceTags(TagCatalog{Version: result.Version, Items: []TagOption{
		{Label: "Книга", Color: "primary", Active: true},
		{Label: "Book", Key: "kniga", Color: "fuchsia", Active: true},
	}})
	if err != nil || len(added.Items) != 2 || !generatedTagKey.MatchString(added.Items[0].Key) || added.Items[1].Key != "kniga" {
		t.Fatal("explicit keys must be reserved before generation", added, err)
	}
	empty, err := added.ReplaceTags(TagCatalog{Version: added.Version, Items: []TagOption{}})
	if err != nil || len(empty.Items) != 0 || empty.Version != added.Version+1 {
		t.Fatal("deletion must remove omitted tags", empty, err)
	}
}

func TestResolveTagLabels(t *testing.T) {
	before := TagCatalog{Version: 6, Items: []TagOption{
		{Key: "new", Label: "Green", Labels: map[string]string{"ru": "Зелёный"}, Color: "green", Active: true},
		{Key: "old", Label: "Архив", Active: false, Color: "red"},
	}}
	// "New" is a name in its own right even though a different tag has key "new".
	labels := []string{" New ", " ЗЕЛЁНЫЙ ", "Green", "new", "Оранж", "оранж", "Архив"}
	after, keys, err := before.ResolveLabels(labels, true)
	if err != nil || after.Version != before.Version+1 || len(after.Items) != 4 {
		t.Fatal(after, err)
	}
	want := []string{after.Items[2].Key, "new", after.Items[3].Key, "old"}
	if !slices.Equal(keys, want) || after.Items[2].Label != "New" || after.Items[3].Label != "Оранж" {
		t.Fatal("order, deduplication and original spelling", keys, after)
	}
	for _, item := range after.Items[2:] {
		if !generatedTagKey.MatchString(item.Key) || !item.Active || item.Color != "neutral" {
			t.Fatal("new tag defaults", item)
		}
	}
	if existing, got, err := after.ResolveLabels(labels, false); err != nil || existing.Version != after.Version || !slices.Equal(got, want) {
		t.Fatal("existing and inactive selections", existing, got, err)
	}
	if item, ok := after.FindLabel("  зелёный "); !ok || item.Key != "new" || item.Color != "green" {
		t.Fatal("lookup by translation", item)
	}
	if _, err := after.WithTag("Архив", "ru"); !errors.Is(err, ErrInvalid) {
		t.Fatal("interactive selection of inactive tag", err)
	}
	if unchanged, got, err := after.ResolveLabels([]string{}, true); err != nil || unchanged.Version != after.Version || got == nil || len(got) != 0 {
		t.Fatal("clear selection", got, err)
	}
	// Simple case folding also covers the two Greek lowercase sigma variants.
	greek, got, err := before.ResolveLabels([]string{"ΟΣ", "ος", "οσ"}, true)
	if err != nil || len(got) != 1 || len(greek.Items) != 3 {
		t.Fatal("inconsistent case folding", got, err)
	}
}

func TestResolveTagLabelLimits(t *testing.T) {
	labels := make([]string, MaxTags)
	for i := range labels {
		labels[i] = strconv.Itoa(i)
	}
	full, keys, err := (TagCatalog{}).ResolveLabels(labels, true)
	if err != nil || len(keys) != MaxTags || full.Version != 1 {
		t.Fatal("single batch at catalog capacity", len(keys), err)
	}
	seen := map[string]bool{}
	for _, key := range keys {
		if seen[key] || !generatedTagKey.MatchString(key) {
			t.Fatal("duplicate or invalid key", key)
		}
		seen[key] = true
	}
	for _, tc := range []struct {
		catalog TagCatalog
		labels  []string
		create  bool
	}{
		{full, []string{"0", "extra"}, true},
		{full, append(labels, "0"), false},
		{TagCatalog{}, []string{"unknown"}, false},
		{TagCatalog{}, []string{"new", "   "}, true},
		{TagCatalog{}, []string{"new", strings.Repeat("я", MaxTagLabel+1)}, true},
		{TagCatalog{}, []string{"new", "bad\x00name"}, true},
	} {
		if next, keys, err := tc.catalog.ResolveLabels(tc.labels, tc.create); !errors.Is(err, ErrInvalid) || keys != nil || len(next.Items) != 0 {
			t.Fatal("invalid batch must not publish partial changes", keys, next, err)
		}
	}
}
