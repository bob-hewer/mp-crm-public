package records

import (
	"errors"
	"testing"
)

func TestTagKeysAndRenames(t *testing.T) {
	first, err := (TagCatalog{}).WithTag("  Оранжевый ")
	if err != nil || first.Key != "oranzhevyy" || first.Items[0].Color != "#64748b" {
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
	result, err := next.ReplaceTags(change)
	if err != nil || result.Items[1].Key != first.Key || result.Items[1].Color != "#123456" {
		t.Fatal(result, err)
	}
	if _, err = result.ReplaceTags(change); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	if _, err = result.ReplaceTags(TagCatalog{Version: result.Version}); !errors.Is(err, ErrInvalid) {
		t.Fatal("deleted active options", err)
	}
}
