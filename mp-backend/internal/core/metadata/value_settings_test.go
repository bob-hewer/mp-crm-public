package metadata_test

import (
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestUnusableFieldLimitsCannotBePublished(t *testing.T) {
	for _, tc := range []struct{ typ, settings string }{{"integer", `{"min":9007199254740992}`}, {"integer", `{"min":2,"max":1}`}, {"decimal", `{"max":"wrong"}`}, {"decimal", `{"min":"-0.1","max":"-0.2"}`}, {"short_text", `{"minLength":8,"maxLength":5}`}, {"attachments", `{"minItems":5,"maxItems":2}`}, {"currency", `{"currency":"usd"}`}} {
		_, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Cost.json": {Data: []byte(fmt.Sprintf(`{"fields":{"value":{"type":%q,"settings":%s}}}`, tc.typ, tc.settings))}})
		if err == nil {
			t.Errorf("%s accepts %s", tc.typ, tc.settings)
		}
	}
}

func TestCustomIntegerLimits(t *testing.T) {
	const definition = `{"attributes":[{"role":"value","kind":"integer","storage":"column","suffix":""}],"settings":{"required":{"kind":"boolean"},"min":{"kind":"integer"},"max":{"kind":"integer"}}}`
	for _, tc := range []struct {
		key, value string
		valid      bool
	}{
		{"min", "9007199254740992", false},
		{"max", "-9007199254740992", false},
		{"min", "9007199254740991", true},
		{"max", "-9007199254740991", true},
	} {
		object := fmt.Sprintf(`{"fields":{"amount":{"type":"custom_int","settings":{"required":true,%q:%s}}}}`, tc.key, tc.value)
		_, err := metadata.Load(resources.Factory(), fstest.MapFS{
			"definition/field-types/custom_int.json": {Data: []byte(definition)},
			"definition/objects/Cost.json":           {Data: []byte(object)},
		})
		if tc.valid {
			if err != nil {
				t.Error(err)
			}
			continue
		}
		issue, ok := metadata.ObjectChangeIssue(err)
		if !ok || issue.Path != "/fields/amount/settings/"+tc.key || issue.Code != "value_out_of_range" {
			t.Errorf("%s=%s: issue=%+v err=%v", tc.key, tc.value, issue, err)
		}
	}
}
