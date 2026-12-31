package messages

import (
	_ "embed"
	"encoding/json"
	"sync"
)

//go:generate node generate.mjs
//go:embed parameters.json
var manifest []byte

var factorySignatures = sync.OnceValue(func() map[string]map[string]string {
	var signatures map[string]map[string]string
	if json.Unmarshal(manifest, &signatures) != nil {
		return nil
	}
	return signatures
})

// ValidOverrides keeps retired keys through upgrades but never accepts a
// new unknown key. Templates without substitutions require no source text.
func ValidOverrides(locale string, prior, overrides map[string]string) bool {
	factory := factorySignatures()[locale]
	if factory == nil {
		return false
	}
	current := map[string]string{}
	for key, value := range overrides {
		if _, ok := factory[key]; ok {
			current[key] = value
		} else if old, ok := prior[key]; !ok || value != old {
			return false
		}
	}
	if len(ValidateCatalog(factory, current)) != 0 {
		return false
	}
	public := EntryOverrides(map[string]map[string]string{locale: current})[locale]
	for _, key := range entryKeys {
		if _, edited := current[key]; edited {
			if _, available := public[key]; !available {
				return false
			}
		}
	}
	return true
}
