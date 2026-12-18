package fieldtypes

import (
	"strings"
	"testing"
)

func TestObjectPaletteColor(t *testing.T) {
	for _, column := range LegacyAccentColumns() {
		want := column.Palette
		if want == "zinc" {
			want = "neutral"
		}
		for _, rgb := range []string{column.Base, column.Pale, column.Light, column.Dark} {
			if got := ObjectPaletteColor(strings.ToUpper(rgb)); got != want || !ValidOptionColor(got) {
				t.Errorf("object swatch %s = %q, want %q", rgb, got, want)
			}
		}
	}
	for rgb, want := range map[string]string{
		"#efB100": "yellow", "#18181B": "neutral", "#2563eb": "blue",
		"#2b7fff": "blue", "#00BC7D": "emerald", "#FF2056": "rose",
	} {
		if got := ObjectPaletteColor(rgb); got != want {
			t.Errorf("object color %s = %q, want %q", rgb, got, want)
		}
	}
	for _, value := range []string{"primary", "secondary", "neutral", "yellow", "#12Ab4C", "#2563eC", "blue-500", "", "#abc"} {
		if got := ObjectPaletteColor(value); got != value {
			t.Errorf("unexpected conversion %q to %q", value, got)
		}
	}
}
