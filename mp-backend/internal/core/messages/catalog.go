package messages

import (
	"maps"
	"strings"
)

func parameters(pattern string) map[string]bool {
	names := map[string]bool{}
	for _, m := range token.FindAllStringSubmatch(pattern, -1) {
		if m[1] != "" && !strings.HasPrefix(m[1], "@") {
			names[m[1]] = true
		}
	}
	return names
}

// ValidateCatalog checks the merged graph so overrides cannot introduce a
// cycle through unchanged translations. Results are keyed by the editable ID.
func ValidateCatalog(factory, overrides map[string]string) map[string]string {
	errors := map[string]string{}
	catalog := map[string]string{}
	maps.Copy(catalog, factory)
	maps.Copy(catalog, overrides)
	for key, value := range catalog {
		original, ok := factory[key]
		if !ok {
			errors[key] = "reference"
			continue
		}
		required := parameters(original)
		if !maps.Equal(required, parameters(value)) {
			errors[key] = "parameters"
			continue
		}
		if len(required) > maxEntries {
			errors[key] = "limit"
			continue
		}
		visiting := map[string]bool{}
		// Reserve one scalar per name. Repeated tokens reuse the rendered argument.
		remaining, size := maxVisits-len(required), 0
		var visit func(string) string
		visit = func(id string) string {
			if visiting[id] {
				return "cycle"
			}
			remaining--
			pattern := catalog[id]
			size += len(pattern)
			if len(visiting) >= maxDepth || remaining < 0 || size > limit {
				return "limit"
			}
			visiting[id] = true
			defer delete(visiting, id)
			for _, m := range token.FindAllStringSubmatch(pattern, -1) {
				if m[1] == "" {
					continue
				}
				remaining--
				if remaining < 0 {
					return "limit"
				}
				target, link := strings.CutPrefix(m[1], "@")
				if m[2] != "" && (link || strings.Count(m[2], "|") != 4) {
					return "plural"
				}
				if link {
					if text, ok := factory[target]; !ok || len(parameters(text)) != 0 {
						return "reference"
					}
					if problem := visit(target); problem != "" {
						return problem
					}
				}
			}
			return ""
		}
		if problem := visit(key); problem != "" {
			errors[key] = problem
		}
	}
	return errors
}
