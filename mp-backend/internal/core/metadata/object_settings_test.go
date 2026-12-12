package metadata

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"mpcrm/resources"
)

func TestEmptyObjectDiscoversTypedSettingsWithProtectedFieldChoices(t *testing.T) {
	source := sourceFiles(map[string]string{"definition/objects/Empty.json": "{}", "definition/objects/Contact.json": `{"fields":{"caption":{"type":"long_text"},"address":{"type":"email"},"hiddenKey":{"type":"short_text"},"somethingElse":{"type":"currency"}},"settings":{"titleField":"hiddenKey","duplicateFields":["address","hiddenKey"],"uniqueSets":[["hiddenKey","caption"]]}}`})
	c, err := Load(resources.Factory(), source)
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	p := d.Protection["objects/Contact"]
	p.Fields["hiddenKey"].Settings["/key"] = SettingAccess{}
	p.Settings["/settings/description"] = SettingAccess{}
	d.Protection["objects/Contact"] = p
	c = mustCompile(t, d)
	for _, o := range c.ManagerView().Objects {
		properties := map[string]ManagerProperty{}
		for _, p := range o.Properties {
			properties[p.Path] = p
		}
		switch o.Key {
		case "Empty":
			for _, key := range []string{"label", "description", "titleField"} {
				p := properties["/settings/"+key]
				want := ""
				if key == "titleField" {
					want = `"name"`
				}
				if p.Kind != "text" || p.Declaration == nil || !p.Editable || string(p.Value) != want {
					t.Errorf("%s unavailable: %+v", key, p)
				}
			}
		case "User":
			if len(o.Properties) != 0 {
				t.Fatal("closed object exposed values")
			}
		case "Contact":
			if _, ok := properties["/settings/description"]; ok {
				t.Fatal("hidden unset setting disclosed")
			}
			if key := properties["/settings/uniqueSets"]; key.Value != nil || key.Declaration == nil || key.Declaration.Shape == nil || key.Declaration.Shape.Items == nil || key.Declaration.Shape.Items.MinItems != 2 {
				t.Errorf("hidden unique set disclosed or missing declaration: %+v", key)
			}
			sets := properties["/settings/uniqueSets"].Declaration.Shape
			if sets.MaxItems != 8 || sets.Items.MaxItems != 8 || !slices.Equal(sets.Items.Items.Choices, []string{"address", "caption", "name", "somethingElse"}) {
				t.Fatalf("incorrect unique set choices: %+v", sets.Items.Items)
			}
			matches := properties["/settings/duplicateFields"]
			if matches.Value != nil || !matches.Editable || matches.Declaration == nil || matches.Declaration.Shape == nil || matches.Declaration.Shape.Items == nil || matches.Declaration.Shape.MaxItems != 8 || !slices.Equal(matches.Declaration.Shape.Items.Choices, []string{"address", "caption", "name", "somethingElse"}) {
				t.Fatalf("protected duplicate key exposed or wrong choices: %+v", matches)
			}
			title := properties["/settings/titleField"]
			if title.Value != nil || title.Declaration == nil || !slices.Equal(title.Declaration.Choices, []string{"address", "caption", "name"}) {
				t.Errorf("title leaked hidden field or has wrong eligible choices: %+v", title)
			}
		}
	}
}

func TestCollectionsDoNotOfferWholeArrayUniqueness(t *testing.T) {
	for _, typ := range []string{"multi_email", "multi_phone", "string_array", "multi_contact", "attachments", "multi_enum", "multi_url"} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": `{"fields":{"grouped":{"type":"` + typ + `"}}}`}))
		if err != nil {
			t.Fatal(err)
		}
		settings, _ := c.AvailableTypeSettings(typ)
		if _, ok := settings["unique"]; ok {
			t.Errorf("%s exposes array uniqueness", typ)
		}
		_, err = Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": `{"fields":{"grouped":{"type":"` + typ + `","settings":{"unique":true}}}}`}))
		if err == nil {
			t.Errorf("accepted unique %s", typ)
		}
	}
}

func TestObjectSettingValidationKeepsExtensionSettings(t *testing.T) {
	for _, tc := range []struct {
		name, settings, field string
		valid                 bool
	}{
		{"basic", `{"label":"Caption","description":"Description","titleField":"caption"}`, `{"type":"short_text"}`, true},
		{"new object without title", `{}`, `{"type":"short_text"}`, true},
		{"factory extension retained", `{"display":{"number":10000000000000000001}}`, `{"type":"integer"}`, true},
		{"wrong label type", `{"label":14}`, `{"type":"short_text"}`, false},
		{"wrong description type", `{"description":false}`, `{"type":"short_text"}`, false},
		{"title must name a field", `{"titleField":"absent"}`, `{"type":"short_text"}`, false},
		{"wrong title type", `{"titleField":true}`, `{"type":"short_text"}`, false},
		{"numeric title", `{"titleField":"caption"}`, `{"type":"integer"}`, false},
		{"excluded rich text", `{"titleField":"caption"}`, `{"type":"rich_text"}`, false},
		{"archived", `{"titleField":"caption"}`, `{"type":"short_text","settings":{"archived":true}}`, false},
		{"deleted", `{"titleField":"caption"}`, `{"type":"short_text","settings":{"deleted":true}}`, false},
		{"audit field", `{"titleField":"createdAt"}`, `{"type":"short_text"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Contact.json": `{"settings":` + tc.settings + `,"fields":{"caption":` + tc.field + `}}`}))
			if (err == nil) != tc.valid {
				t.Fatal(err)
			}
			if tc.valid {
				raw, _ := json.Marshal(c.Definitions())
				if !strings.Contains(string(raw), `"Contact"`) {
					t.Fatal("object missing from receipt")
				}
			}
		})
	}
}
