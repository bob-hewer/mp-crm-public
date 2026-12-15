package transfer

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

func valuesCatalog(t *testing.T) *metadata.Catalog {
	t.Helper()
	return entityCatalog(t, fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{
        "name":{"type":"short_text"},
        "count":{"type":"integer"},"price":{"type":"currency","settings":{"currency":"RUB"}},"unit":{"type":"currency"},
        "ratio":{"type":"decimal"},"due":{"type":"date"},"stamp":{"type":"datetime"},"flag":{"type":"boolean"},"elapsed":{"type":"duration"},
        "links":{"type":"multi_url"},"phones":{"type":"multi_phone"},"emails":{"type":"multi_email"},"labels":{"type":"string_array"},
        "colors":{"type":"multi_enum","settings":{"options":["blue","red"]}},"body":{"type":"rich_text"},
        "files":{"type":"attachments"},"photo":{"type":"image"},"external":{"type":"short_text","settings":{"editability":"api_only"}},
        "buyer":{"type":"relation"}},"relations":{"buyer":{"targets":["User"]}}}`)}})
}

func parsedRow(t *testing.T, data string) map[string]any {
	t.Helper()
	row, err := jsonutil.ParseObject([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func TestConvertValuesPhysicalColumns(t *testing.T) {
	c := valuesCatalog(t)
	input := parsedRow(t, `{
      "name":"Счёт","price":9007199254740991.1200,"ratio":1.203e-7,"due":"2026-03-24","stamp":"2026-03-24T11:40:00.123456+03:00",
      "flag":false,"count":23,"elapsed":45,"links":["https://example.test"],"emails":["me@example.test"],"phones":["+79991112233"],
      "labels":["x","x","y"],"colors":["blue","red"],"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello"}]}]},
      "photo":null,"files":[],"external":null}`)
	values, err := convertValues(c, "Invoice", input, nil)
	if err != nil {
		t.Fatal(err)
	}
	if values["priceValue"] != "9007199254740991.1200" || values["priceCurrency"] != "RUB" || values["ratio"] != "0.0000001203" || values["flag"] != false {
		t.Fatal(values)
	}
	for _, key := range []string{"links", "emails", "phones", "labels", "colors", "files"} {
		if !reflect.DeepEqual(values[key], input[key]) {
			t.Fatal(key, values[key])
		}
	}
	if _, ok := values["price"]; ok || input["price"] != json.Number("9007199254740991.1200") {
		t.Fatal("mutated source")
	}
	if _, err = records.DecodeValues(c, access.Principal{}, "Invoice", values, true); err != nil {
		t.Fatal(err)
	}
}

func TestConvertValuesUsesSourceDenominationAndExplicitNulls(t *testing.T) {
	c := valuesCatalog(t)
	entity := []byte(`{"formatVersion":2,"key":"Invoice","fields":{"unit":{"type":"currency","config":{"currency":"EUR"}},"price":{"type":"currency","config":{"currency":"RUB"}}}}`)
	got, err := convertValues(c, "Invoice", parsedRow(t, `{"unit":10.50,"price":null}`), entity)
	if err != nil || !reflect.DeepEqual(got, map[string]any{"unitValue": "10.50", "unitCurrency": "EUR", "priceValue": nil, "priceCurrency": nil}) {
		t.Fatal(got, err)
	}
}

func TestConvertValuesRejectsLossAndForeignColumns(t *testing.T) {
	c := valuesCatalog(t)
	for _, data := range []string{
		`{"missing":null}`, `{"count":9007199254740992}`, `{"count":1.5}`, `{"due":"2025-02-29"}`, `{"ratio":1e-5000000}`,
		`{"priceValue":19}`, `{"price":"20.25 USD"}`, `{"unit":100}`, `{"emails":[null]}`, `{"phones":[12]}`,
		`{"labels":"[1,2]"}`, `{"colors":["blue","blue"]}`, `{"buyer":"x"}`, `{"files":["10000000-0000-4000-8000-000000000001"]}`,
		`{"body":{"type":"unsupported"}}`, `{"photo":{"key":"retained"}}`, `{"external":"protected"}`,
	} {
		got, err := convertValues(c, "Invoice", parsedRow(t, data), nil)
		if got != nil || !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s %v %v", data, got, err)
		}
	}
	for _, def := range []string{
		`not-json`,
		`{"formatVersion":2,"key":"Invoice","fields":{"price":{"type":"decimal"}}}`,
		`{"formatVersion":2,"key":"Invoice","fields":{"price":{"type":"currency","config":{"currency":"EUR"}}}}`,
		`{"formatVersion":2,"key":"Invoice","fields":{"price":{"type":"currency"}}}`,
		`{"formatVersion":2,"key":"Other","fields":{"price":{"type":"currency","config":{"currency":"RUB"}}}}`,
	} {
		if _, err := convertValues(c, "Invoice", parsedRow(t, `{"price":10}`), []byte(def)); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %s", def)
		}
	}
}

func convertValues(c *metadata.Catalog, object string, values map[string]any, entity []byte) (map[string]any, error) {
	plan, err := planValues(c, object, entity)
	if err != nil {
		return nil, err
	}
	return plan.convertValues(values)
}
