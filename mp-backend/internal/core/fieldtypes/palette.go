package fieldtypes

import "strings"

// AccentColumn is one family from the v1 appearance picker.
type AccentColumn struct {
	Palette, Base, Pale, Light, Dark string
}

// LegacyAccentColumns returns the original swatches in picker order. Themes,
// workflow buttons and object colors map the same columns to different roles.
func LegacyAccentColumns() []AccentColumn {
	return []AccentColumn{
		{"red", "#fb2c36", "#fee2e2", "#fca5a5", "#9f0712"},
		{"orange", "#f97316", "#ffedd5", "#fdba74", "#9a3412"},
		{"yellow", "#efb100", "#fef9c3", "#fde047", "#894b00"},
		{"lime", "#84cc16", "#ecfccb", "#bef264", "#3f6212"},
		{"green", "#00c950", "#dcfce7", "#86efac", "#016630"},
		{"teal", "#14b8a6", "#ccfbf1", "#5eead4", "#115e59"},
		{"cyan", "#00cddd", "#cffafe", "#67e8f9", "#155e75"},
		{"sky", "#0ea5e9", "#e0f2fe", "#7dd3fc", "#075985"},
		{"blue", "#3b82f6", "#dbeafe", "#93c5fd", "#1e40af"},
		{"indigo", "#6366f1", "#e0e7ff", "#a5b4fc", "#3730a3"},
		{"purple", "#a855f7", "#f3e8ff", "#d8b4fe", "#6b21a8"},
		{"zinc", "#52525b", "#e4e4e7", "#a1a1aa", "#000000"},
	}
}

var objectSwatches = func() map[string]string {
	swatches := map[string]string{
		// Old object defaults outside the picker.
		"#18181b": "neutral", "#2563eb": "blue",
		// Current catalog families at shade 500 in clipped sRGB. Red and
		// green already use the same base as the original picker.
		"#ff6900": "orange", "#fe9a00": "amber", "#f0b100": "yellow",
		"#7ccf00": "lime", "#00bc7d": "emerald", "#00bba7": "teal",
		"#00b8db": "cyan", "#00a6f4": "sky", "#2b7fff": "blue",
		"#615fff": "indigo", "#8e51ff": "violet", "#ad46ff": "purple",
		"#e12afb": "fuchsia", "#f6339a": "pink", "#ff2056": "rose",
		"#737373": "neutral",
	}
	for _, column := range LegacyAccentColumns() {
		name := column.Palette
		if name == "zinc" {
			name = "neutral"
		}
		for _, rgb := range []string{column.Base, column.Pale, column.Light, column.Dark} {
			swatches[rgb] = name
		}
	}
	return swatches
}()

// ObjectPaletteColor converts exact object swatches to shade-independent keys.
// Keep custom RGB values verbatim so an import or unrelated edit is lossless.
func ObjectPaletteColor(value string) string {
	if len(value) == 7 && value[0] == '#' {
		if name, ok := objectSwatches[strings.ToLower(value)]; ok {
			return name
		}
	}
	return value
}
