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
