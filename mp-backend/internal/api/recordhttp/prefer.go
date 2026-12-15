package recordhttp

import (
	"net/http"
	"strings"
)

// RFC 7240 considers only the first occurrence of a preference across all
// header lines. Unrelated preferences and optional parameters are ignored.
func prefersRepresentation(header http.Header) bool {
	for _, line := range header.Values("Prefer") {
		for line != "" {
			var preference string
			preference, line = nextPreference(line)
			token, _, _ := strings.Cut(preference, ";")
			name, value, _ := strings.Cut(token, "=")
			if strings.EqualFold(strings.TrimSpace(name), "return") {
				value = strings.TrimSpace(value)
				return value == "representation" || value == `"representation"`
			}
		}
	}
	return false
}

// A comma inside a quoted value does not begin a new preference.
func nextPreference(line string) (string, string) {
	quoted := false
	for i := 0; i < len(line); i++ {
		switch line[i] {
		case '"':
			quoted = !quoted
		case '\\':
			if quoted {
				i++
			}
		case ',':
			if !quoted {
				return line[:i], line[i+1:]
			}
		}
	}
	return line, ""
}
