package fieldtypes

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const MaxOptionLabel = 120

var optionIcon = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
var legacyOptionColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}$`)

func ValidOptionIcon(icon string) bool {
	return icon == "" || len(icon) <= 100 && optionIcon.MatchString(icon)
}

func CatalogColors() []string {
	return []string{
		"primary", "secondary", "neutral", "red", "orange", "amber", "yellow", "lime", "green",
		"emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
	}
}

func ValidOptionColor(color string) bool {
	return color == "" || slices.Contains(CatalogColors(), color) || legacyOptionColor.MatchString(color)
}

func ValidOptionLabels(labels map[string]string, maxLength int) bool {
	for locale, label := range labels {
		if locale != "ru" && locale != "en" || strings.TrimSpace(label) == "" ||
			strings.ContainsRune(label, 0) || utf8.RuneCountInString(label) > maxLength {
			return false
		}
	}
	return true
}
