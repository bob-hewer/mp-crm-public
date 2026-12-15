package records

import (
	"errors"
	"strings"
	"testing"
)

func TestTagKeysAndRenames(t *testing.T) {
	first, err := (TagCatalog{}).WithTag("  Оранжевый ", "ru")
	if err != nil || first.Key != "oranzhevyy" || first.Items[0].Color != "neutral" ||
		len(first.Items[0].Labels) != 1 || first.Items[0].Labels["ru"] != "Оранжевый" {
		t.Fatal(first, err)
	}
	same, err := first.WithTag("ОРАНЖЕВЫЙ", "en")
	if err != nil || same.Key != first.Key || same.Version != first.Version || same.Items[0].Labels["en"] != "" {
		t.Fatal(same, err)
	}
	next, err := first.WithTag("oranzhevyy", "")
	if err != nil || next.Key != "oranzhevyy_2" {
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
	if err != nil || len(added.Items) != 2 || added.Items[0].Key != "kniga_2" || added.Items[1].Key != "kniga" {
		t.Fatal("explicit keys must be reserved before generation", added, err)
	}
	empty, err := added.ReplaceTags(TagCatalog{Version: added.Version, Items: []TagOption{}})
	if err != nil || len(empty.Items) != 0 || empty.Version != added.Version+1 {
		t.Fatal("deletion must remove omitted tags", empty, err)
	}
}
