package fieldtypes

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const MaxOptionLabel = 120

var optionIcon = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
var legacyOptionColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}$`)

func ValidOptionIcon(icon string) bool {
	return icon == "" || len(icon) <= 100 && optionIcon.MatchString(icon)
}

func ValidOptionColor(color string) bool {
	switch color {
	case "", "primary", "secondary", "neutral", "red", "orange", "amber", "yellow", "lime", "green",
		"emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose":
		return true
	}
	return legacyOptionColor.MatchString(color)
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
