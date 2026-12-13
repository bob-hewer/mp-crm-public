package records

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestInternationalPhoneNumbers(t *testing.T) {
	def := `{"fields":{"number":{"type":"phone"},"numbers":{"type":"multi_phone"},"office":{"type":"contact"},"contacts":{"type":"multi_contact"}}}`
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Customer.json": {Data: []byte(def)}})
	if err != nil {
		t.Fatal(err)
	}
	decode := func(values map[string]any) (Input, error) {
		return DecodeValues(c, access.Principal{}, "Customer", values, false)
	}

	for _, number := range []string{
		"+79991234567", "+77771234567", "+33123456789", "+12025550129", "+4930123456", "+493012345",
		"+12005550123",               // Possible length, unknown range.
		"+376222222", "+37622222222", // Andorra has a gap at seven national digits.
		"+13101234", "+80012345678", "+330123456789", "+378812345", "+540111512345678",
		"\u0085 +12025550129 \u0085",
	} {
		got, err := decode(map[string]any{"number": number})
		if err != nil || got.Columns["number"] != strings.TrimSpace(number) {
			t.Errorf("%q: got %v, %v", number, got.Columns["number"], err)
		}
	}
	for _, number := range []string{
		"+", "+7", "+12", "+7999", "+3312", "+9991234", "+123456789012345", "+13111234",
		"+3762222222", "+44162412345", "+29080000", "+59971234567", "+0123456789", "+12025550129x",
		"\ufeff+12025550129\ufeff", "+１2025550129", "+1 2025550129", "+7912345678901234",
	} {
		_, err := decode(map[string]any{"number": number})
		if issues := ValidationIssues(err); len(issues) != 1 || issues[0].Field != "number" || issues[0].Code != "invalid_phone" {
			t.Errorf("%q: expected invalid_phone, got %+v", number, issues)
		}
	}

	for _, tc := range []struct {
		values                 map[string]any
		field, attribute, path string
	}{
		{map[string]any{"numbers": []any{"+12025550129", "+7999"}}, "numbers", "", "/numbers/1"},
		{map[string]any{"officeKind": "phone", "officeValue": "+9991234", "officeLabel": "office"}, "office", "officeValue", ""},
		{map[string]any{"contacts": []any{
			map[string]any{"kind": "email", "value": "a@example.org", "label": "work"},
			map[string]any{"kind": "phone", "value": "+3312", "label": "work"},
		}}, "contacts", "contactsValue", "/contacts/1/value"},
	} {
		_, err := decode(tc.values)
		issues := ValidationIssues(err)
		if len(issues) != 1 || issues[0].Code != "invalid_phone" || issues[0].Field != tc.field || issues[0].Attribute != tc.attribute || issues[0].Path != tc.path {
			t.Errorf("%s: wrong phone issue %+v", tc.field, issues)
		}
	}

	// Tightening writes must preserve readable historical values and explicit clears.
	historical, ok, err := ReadFieldValue(c, "Customer", "number", map[string]any{"number": "+7999"})
	if err != nil || !ok || len(historical.Items()) != 1 || historical.Items()[0]["value"] != "+7999" {
		t.Fatal(historical, ok, err)
	}
	cleared, err := decode(map[string]any{"number": nil, "numbers": nil})
	if err != nil || !cleared.Values["number"].Empty() || !cleared.Values["numbers"].Empty() {
		t.Fatal(cleared, err)
	}

	// The generator supplies a larger differential corpus when refreshing
	// the metadata. Ordinary Go tests do not need a JavaScript installation.
	if path := os.Getenv("MPCRM_PHONE_CASES"); path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var expected map[string]bool
		if err := json.Unmarshal(data, &expected); err != nil || len(expected) == 0 {
			t.Fatalf("invalid phone corpus: %v", err)
		}
		for number, possible := range expected {
			if possiblePhone(number) != possible {
				t.Errorf("editor isPossiblePhoneNumber(%q) = %t", number, possible)
			}
		}
	}
}
