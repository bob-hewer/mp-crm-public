package metadata

import (
	"maps"
)

const MessageDirectory = "definition/messages"

func MessageLocale(locale string) bool { return locale == "en" || locale == "ru" }

func (c *Catalog) MessageOverrides() map[string]map[string]string {
	return cloneMessages(c.definitions.Messages)
}
func cloneMessages(src map[string]map[string]string) map[string]map[string]string {
	result := maps.Clone(src)
	for k, v := range result {
		result[k] = maps.Clone(v)
	}
	return result
}

func readMessages(dst *map[string]map[string]string, locale string, raw []byte) error {
	if !MessageLocale(locale) {
		return ErrInvalidChange
	}
	doc, _, _, err := DecodeSourceFile(MessageDirectory+"/"+locale+".json", raw)
	if err != nil {
		return err
	}
	values, ok := doc["messages"].(map[string]any)
	if !ok || len(doc) != 1 {
		return ErrInvalidChange
	}
	catalog := map[string]string{}
	for k, v := range values {
		text, ok := v.(string)
		if !ok {
			return ErrInvalidChange
		}
		catalog[k] = text
	}
	if *dst == nil {
		*dst = map[string]map[string]string{}
	}
	(*dst)[locale] = catalog
	return nil
}
