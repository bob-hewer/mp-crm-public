package resources_test

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestFactoryIncludesProtectedUserAndLegacyFieldInventory(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	for _, key := range []string{"short_text", "long_text", "rich_text", "string_array", "email", "multi_email", "contact", "multi_contact", "phone", "multi_phone", "url", "multi_url", "integer", "decimal", "currency", "boolean", "date", "datetime", "duration", "enum", "multi_enum", "image", "attachments", "relation", "relation_many", "uuid", "auto_number", "expression", "lookup", "rollup", "parent", "parent_many", "createdAt", "updatedAt", "createdBy", "updatedBy"} {
		if _, ok := d.FieldTypes[key]; !ok {
			t.Error(key)
		}
	}
	for _, key := range []string{"name", "login", "passwordHash", "userType", "createdAt", "updatedAt", "createdBy", "updatedBy"} {
		if _, ok := d.Objects["User"].Fields[key]; !ok {
			t.Error(key)
		}
	}
}

func TestFactoryPoliciesApplyToFieldsInEveryObject(t *testing.T) {
	instance := fstest.MapFS{
		"definition/objects/Payment.json": {Data: []byte(`{"fields":{"amount":{"type":"currency"}}}`)},
	}
	c, err := metadata.Load(resources.Factory(), instance)
	if err != nil {
		t.Fatal(err)
	}
	for key := range c.Definitions().FieldTypes {
		if a := c.TypeCompositionAccess(key); !a.Visible || a.Editable {
			t.Errorf("factory type %s composition should be read-only: %+v", key, a)
		}
	}
	for _, key := range []string{"amountCurrency", "amountValue"} {
		if a := c.AttributeAccess("Payment", key); !a.Visible || a.Open {
			t.Errorf("generated %s should be listed with settings closed: %+v", key, a)
		}
		if use := c.AttributeUse("Payment", key); !use.Visible || !use.Filterable || !use.Calculable {
			t.Errorf("closed %s settings unexpectedly restrict use: %+v", key, use)
		}
	}
	if a := c.FieldAccess("Payment", "amount"); !a.Visible || !a.Open {
		t.Fatalf("ordinary currency field must open in the field manager: %+v", a)
	}
	if a := c.FieldSetting("Payment", "amount", "/settings/label"); !a.Visible || !a.Editable {
		t.Fatalf("currency label must be editable: %+v", a)
	}
	for _, object := range []string{"Payment", "User"} {
		for _, field := range []string{"createdAt", "updatedAt", "createdBy", "updatedBy"} {
			if a := c.FieldAccess(object, field); !a.Visible || a.Open {
				t.Errorf("%s.%s should be listed with settings closed, got %+v", object, field, a)
			}
		}
	}
	if a := c.FieldAccess("User", "passwordHash"); a.Visible || a.Open {
		t.Fatalf("password verifier exposed in manager: %+v", a)
	}
}
