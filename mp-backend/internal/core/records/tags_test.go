package records

import (
	"errors"
	"testing"
)

func TestTagKeysAndRenames(t *testing.T) {
	first, err := (TagCatalog{}).WithTag("  Оранжевый ")
	if err != nil || first.Key != "oranzhevyy" || first.Items[0].Color != "neutral" {
		t.Fatal(first, err)
	}
	same, err := first.WithTag("ОРАНЖЕВЫЙ")
	if err != nil || same.Key != first.Key || same.Version != first.Version {
		t.Fatal(same, err)
	}
	next, err := first.WithTag("oranzhevyy")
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
	if existing, err := result.WithTag("NEW NAME"); err != nil || existing.Key != first.Key || existing.Version != result.Version {
		t.Fatal("localized lookup", existing, err)
	}
	if _, err = result.ReplaceTags(change); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	for _, invalid := range []TagOption{
		{Label: "New", Key: "Invalid"},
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
