package metadata

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"mpcrm/resources"
)

func TestEmptyObjectDiscoversTypedSettingsWithProtectedFieldChoices(t *testing.T) {
	source := sourceFiles(map[string]string{"definition/objects/Empty.json": "{}", "definition/objects/Contact.json": `{"fields":{"caption":{"type":"long_text"},"address":{"type":"email"},"hiddenKey":{"type":"short_text"},"somethingElse":{"type":"currency"}},"settings":{"titleField":"hiddenKey","indexes":{"fields":[{"field":"address","dedup":true},{"field":"hiddenKey","dedup":true}],"groups":[{"fields":["hiddenKey","caption"],"unique":true}]}}}`})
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
			for _, key := range []string{"label", "pluralLabel", "icon", "color", "description", "titleField"} {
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
			matches := properties["/settings/indexes"]
			if matches.Value != nil || !matches.Editable || matches.Declaration == nil || matches.Declaration.Shape == nil || len(matches.Declaration.Shape.Properties) != 2 {
				t.Fatalf("protected index exposed or missing declaration: %+v", matches)
			}
			variants := matches.Declaration.Shape.Properties
			want := []string{"address", "caption", "name", "somethingElse"}
			group := variants["groups"].Items
			id := group.Properties["id"]
			if id.Kind != "integer" || id.Minimum == nil || *id.Minimum != 1 || id.Maximum == nil || *id.Maximum != MaxIndexGroupID || slices.Contains(group.Required, "id") {
				t.Fatalf("invalid automatic ID declaration: %+v", group)
			}
			fields := variants["groups"].Items.Properties["fields"]
			if !slices.Equal(variants["fields"].Items.Properties["field"].Choices, want) || fields.MinItems != 2 || fields.MaxItems != 8 || !slices.Equal(fields.Items.Choices, want) || !*variants["groups"].Items.Properties["unique"].Const || *variants["groups"].Items.Properties["dedup"].Const {
				t.Fatalf("wrong index choices: %+v", variants)
			}
			title := properties["/settings/titleField"]
			if title.Value != nil || title.Declaration == nil || !slices.Equal(title.Declaration.Choices, []string{"address", "caption", "name"}) {
				t.Errorf("title leaked hidden field or has wrong eligible choices: %+v", title)
			}
		}
	}
}

func TestCollectionsDoNotOfferWholeArrayUniqueness(t *testing.T) {
	for _, typ := range []string{"multi_email", "multi_phone", "string_array", "checklist", "multi_contact", "attachments", "multi_enum", "multi_url"} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": `{"fields":{"grouped":{"type":"` + typ + `"}}}`}))
		if err != nil {
			t.Fatal(err)
		}
		settings, _ := c.AvailableTypeSettings(typ)
		if _, ok := settings["unique"]; ok {
			t.Errorf("%s exposes array uniqueness", typ)
		}
		_, err = Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": `{"settings":{"indexes":{"fields":[{"field":"grouped","unique":true}]}},"fields":{"grouped":{"type":"` + typ + `"}}}`}))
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
		{"translations", `{"translations":{"ru":{"label":"Заказ","pluralLabel":"Заказы","fields":{"caption":"Описание"}}}}`, `{"type":"short_text"}`, true},
		{"unknown translated field", `{"translations":{"ru":{"fields":{"absent":"Описание"}}}}`, `{"type":"short_text"}`, false},
		{"non-text translation", `{"translations":{"en":{"label":123}}}`, `{"type":"short_text"}`, false},
		{"menu appearance", `{"pluralLabel":"Orders","icon":"shopping-cart","color":"#12Ab4C"}`, `{"type":"short_text"}`, true},
		{"palette and icon", `{"color":"blue","icon":"3d-cube-sphere"}`, `{"type":"short_text"}`, true},
		{"theme role", `{"color":"secondary","icon":"clock-filled"}`, `{"type":"short_text"}`, true},
		{"invalid menu color", `{"color":"blue-500"}`, `{"type":"short_text"}`, false},
		{"board", `{"kanbanEnabled":true,"kanbanField":"caption","kanbanColorColumns":false,"kanbanCreateInOptions":["a"],"kanbanTotalField":"caption","kanbanTotalOperation":"count"}`, `{"type":"enum","settings":{"options":["a","b"]}}`, true},
		{"invalid board grouping", `{"kanbanField":"caption"}`, `{"type":"short_text"}`, false},
		{"invalid creation key", `{"kanbanField":"caption","kanbanCreateInOptions":["not a key"]}`, `{"type":"enum","settings":{"options":["a","b"]}}`, false},
		{"incomplete total", `{"kanbanTotalField":"caption"}`, `{"type":"integer"}`, false},
		{"unsupported total", `{"kanbanTotalField":"caption","kanbanTotalOperation":"sum"}`, `{"type":"date"}`, false},
		{"history tab", `{"historyEnabled":false}`, `{"type":"date"}`, true},
		{"invalid history flag", `{"historyEnabled":"false"}`, `{"type":"date"}`, false},
		{"priority without field", `{"priorityEnabled":true}`, `{"type":"enum"}`, false},
		{"invalid priority flag", `{"priorityEnabled":"true"}`, `{"type":"enum"}`, false},
		{"priority without shared list", `{"priorityEnabled":true,"priorityField":"caption"}`, `{"type":"enum","settings":{"options":["normal","high"]}}`, false},
		{"disabled stale priority", `{"priorityEnabled":false,"priorityField":"gone"}`, `{"type":"enum"}`, true},
		{"invalid calendar flag", `{"calendarEnabled":"true"}`, `{"type":"date"}`, false},
		{"invalid icon", `{"icon":"IconUser"}`, `{"type":"short_text"}`, false},
		{"icon path", `{"icon":"folder/document"}`, `{"type":"short_text"}`, false},
		{"non-text plural", `{"pluralLabel":123}`, `{"type":"short_text"}`, false},
		{"new object without title", `{}`, `{"type":"short_text"}`, true},
		{"factory extension retained", `{"display":{"number":10000000000000000001}}`, `{"type":"integer"}`, true},
		{"obsolete groups", `{"uniqueSets":[["name","caption"]]}`, `{"type":"short_text"}`, false},
		{"obsolete hints", `{"duplicateFields":["caption"]}`, `{"type":"short_text"}`, false},
		{"obsolete field switch", `{}`, `{"type":"short_text","settings":{"unique":true}}`, false},
		{"wrong label type", `{"label":14}`, `{"type":"short_text"}`, false},
		{"wrong description type", `{"description":false}`, `{"type":"short_text"}`, false},
		{"custom title needs a field", `{"implicitName":false}`, `{"type":"short_text"}`, false},
		{"implicit name needs a boolean", `{"implicitName":"false","titleField":"caption"}`, `{"type":"short_text"}`, false},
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

func TestCustomInitialTitle(t *testing.T) {
	const caption = `"caption":{"type":"short_text","settings":{"label":"Caption","required":true}}`
	const labels = `"translations":{"ru":{"fields":{"caption":"Заголовок"}}}`
	const title = `"titleField":"caption"`
	const settings = `"implicitName":false,` + title + "," + labels
	const source = `{"settings":{` + settings + `},"fields":{` + caption + `}}`
	factory, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	overrides, err := factory.ManagerOverrides(resources.Factory(), nil, map[string]json.RawMessage{"Entry": json.RawMessage(source)})
	if err != nil {
		t.Fatal(err)
	}
	c, err := LoadObjects(resources.Factory(), nil, overrides)
	if err != nil {
		t.Fatal(err)
	}
	if c.TitleField("Entry") != "caption" || c.Translations("Entry")["ru"].Fields["caption"] != "Заголовок" {
		t.Fatal("an explicit localized title must survive publication")
	}
	if _, _, ok := c.RecordField("Entry", "name"); ok {
		t.Fatal("custom title also generated a name field")
	}
	if field, _, ok := c.RecordField("Entry", "caption"); !ok || string(field.Settings["required"]) != "true" {
		t.Fatal("missing required title")
	}
	reloaded, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": source}))
	if err != nil || c.Digest() != reloaded.Digest() {
		t.Fatalf("reloading a custom title changed the catalog: %v", err)
	}

	// Older objects can have an implicit name even when their title is another field.
	const legacy = `{"settings":{` + title + `},"fields":{` + caption + `}}`
	const declared = `{"settings":{` + settings + `},"fields":{` + caption + `,"name":{"type":"short_text"}}}`
	for _, document := range []string{legacy, declared} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": document}))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, ok := c.RecordField("Entry", "name"); !ok || c.TitleField("Entry") != "caption" {
			t.Fatal("an existing name field was lost or replaced the chosen title")
		}
	}
}

func TestPriorityBinding(t *testing.T) {
	id := FieldCatalogID("Task", "priority")
	field := `{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"},"defaultValue":"normal"}}`
	raw := `{"settings":{"priorityEnabled":true,"priorityField":"rank","pipeline":{
		"field":"stage","selector":"flow","stages":[{"key":"normal","kind":"start"},{"key":"high","kind":"success"},{"key":"medium","kind":"failure"}],
		"transitions":[{"from":"normal","to":"high"},{"from":"normal","to":"medium"}]}},
		"fields":{"rank":` + field + `,"flow":` + field + `,"stage":` + field + `,"other":{"type":"enum"}}}`
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Deal.json": raw}))
	if err != nil {
		t.Fatal(err)
	}
	settings, _ := c.AvailableObjectSettings("Deal")
	if c.PriorityField("Deal") != "rank" || !slices.Equal(settings["priorityField"].Choices, []string{"rank"}) {
		t.Fatal("bad priority field choices", settings["priorityField"])
	}
	for _, key := range []string{"flow", "stage", "other", "name", "missing"} {
		d := c.Definitions()
		d.Objects["Deal"].Settings["priorityField"], _ = json.Marshal(key)
		if _, err := Compile(d); err == nil {
			t.Errorf("priority accepted %q", key)
		}
	}
	for _, flag := range []string{"hidden", "archived", "deleted", "systemManaged"} {
		d := c.Definitions()
		d.Objects["Deal"].Fields["rank"].Settings[flag] = json.RawMessage("true")
		if _, err := Compile(d); err == nil {
			t.Errorf("active priority accepted %s field", flag)
		}
	}
	d := c.Definitions()
	d.Objects["Deal"].Settings["pipeline"] = json.RawMessage(strings.Replace(string(d.Objects["Deal"].Settings["pipeline"]), `"stage"`, `"rank"`, 1))
	if _, err := Compile(d); err == nil {
		t.Fatal("active priority became a pipeline field")
	}
}

func TestObjectNavigationOnlyNarrowsPublishedVisibility(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Proposal.json": `{"settings":{"showNavigation":false}}`,
		"definition/objects/Offer.json":    `{"settings":{"showNavigation":true}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	if use := c.ObjectUse("Proposal"); use.Navigation || !use.Visible || !use.Relatable {
		t.Fatalf("hiding the menu item affected other consumers: %+v", use)
	}
	d := c.Definitions()
	d.Protection["objects/Offer"].ObjectUse.Navigation = false
	if mustCompile(t, d).ObjectUse("Offer").Navigation {
		t.Fatal("instance preference enabled navigation denied by factory policy")
	}
	policy := d.Protection["objects/Offer"].ObjectUse
	policy.Navigation, policy.ManualRelationTarget, policy.ServiceOnly = true, true, true
	service := mustCompile(t, d)
	if use := service.ObjectUse("Offer"); !use.ServiceOnly || use.Navigation || use.ManualRelationTarget || !use.Visible {
		t.Fatal("service objects must remain readable without general navigation or new manual links")
	}
	settings, open := service.AvailableObjectSettings("Offer")
	if _, shown := settings["showNavigation"]; !open || shown || service.ObjectSetting("Offer", "/settings/showNavigation").Editable {
		t.Fatal("the manager must not offer navigation for a service object")
	}
}

func TestRecordImageUniqueness(t *testing.T) {
	for _, settings := range []string{`{}`, `{"mode":"none"}`, `{"mode":"avatar"}`, `{"hidden":true}`} {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Contact.json": `{"fields":{"profile":{"type":"image","settings":{"mode":"cover"}},"alternate":{"type":"image","settings":` + settings + `}}}`,
		}))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Object != "Contact" || issue.Field != "profile" || issue.Path != "/fields/profile/type" || issue.Code != "duplicate_image_field" {
			t.Errorf("second active image with %s: %+v (%v)", settings, issue, err)
		}
	}
}

func TestRecordImageIndex(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Contact.json": `{"fields":{"profile":{"type":"image","settings":{"mode":"avatar"}}}}`,
		"definition/objects/Event.json": `{"fields":{
		  "archived":{"type":"image","settings":{"mode":"avatar","archived":true}},
		  "deleted":{"type":"image","settings":{"mode":"avatar","deleted":true}},
		  "banner":{"type":"image","settings":{"mode":"cover"}}
		}}`,
		"definition/objects/Legacy.json":    `{"fields":{"photo":{"type":"image"}}}`,
		"definition/objects/NoPreview.json": `{"fields":{"photo":{"type":"image","settings":{"mode":"none"}}}}`,
		"definition/objects/Hidden.json":    `{"fields":{"photo":{"type":"image","settings":{"mode":"avatar","hidden":true}}}}`,
		"definition/objects/Archived.json":  `{"settings":{"archived":true},"fields":{"photo":{"type":"image","settings":{"mode":"cover"}}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for object, want := range map[string][2]string{
		"Contact": {"profile", "avatar"}, "Event": {"banner", "cover"},
		"Legacy": {}, "NoPreview": {}, "Hidden": {}, "Archived": {}, "Absent": {},
	} {
		if field, mode := c.RecordImage(object); field != want[0] || mode != want[1] {
			t.Errorf("%s image = (%q, %q), want %v", object, field, mode, want)
		}
	}
}

func TestObjectCaptionsHonorFieldVisibility(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Contact.json": `{"fields":{"caption":{"type":"short_text"},"hidden":{"type":"short_text"}},"settings":{"translations":{"ru":{"label":"Контакт","pluralLabel":"Контакты","fields":{"caption":"Описание","hidden":"Скрыто"}}}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	p := d.Protection["objects/Contact"]
	p.Fields["hidden"].Settings["/key"] = SettingAccess{}
	d.Protection["objects/Contact"] = p
	c = mustCompile(t, d)
	captions := c.Translations("Contact")["ru"]
	if captions.Label != "Контакт" || captions.PluralLabel != "Контакты" || len(captions.Fields) != 1 || captions.Fields["caption"] != "Описание" {
		t.Fatalf("incorrect captions: %+v", captions)
	}
	for _, obj := range c.ManagerView().Objects {
		if obj.Key != "Contact" {
			continue
		}
		for _, property := range obj.Properties {
			if property.Path == "/settings/translations" && (len(property.Value) > 0 || property.Editable) {
				t.Fatal("manager disclosed a hidden field caption or allowed replacing it blindly")
			}
		}
	}
}

func TestRecordScheduleBindings(t *testing.T) {
	const prefix = `{"fields":{"from":{"type":"date"},"until":{"type":"date"},"due":{"type":"datetime"},"seconds":{"type":"duration"},"day":{"type":"boolean"}},"settings":{`
	load := func(settings string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Deal.json": prefix + settings + "}}"}))
	}
	c, err := load(`"tasksEnabled":true,"bookingEnabled":true,"scheduleStartField":"from","scheduleEndField":"until","taskDeadlineField":"due"`)
	if err != nil {
		t.Fatal(err)
	}
	s := c.TaskSchedule("Deal")
	if !c.TasksEnabled("Deal") || !c.BookingEnabled("Deal") || !s.DateOnly || s.Start != "from" || s.End != "until" || s.Deadline != "due" || c.TasksEnabled("Task") {
		t.Fatal(s)
	}
	for object, keys := range map[string]map[string]string{
		"Task": {"start": "start", "end": "end", "duration": "duration", "allDay": "allDay", "deadline": "deadline"},
		"Deal": {"from": "start", "until": "end", "due": "deadline"},
	} {
		for key, role := range keys {
			want := UseAccess{Visible: true, Filterable: true, Calculable: true, ComponentOnly: true}
			if c.ScheduleRole(object, key) != role || c.FieldUse(object, key) != want || c.AttributeUse(object, key) != want {
				t.Fatal(object, key, c.ScheduleRole(object, key), c.FieldUse(object, key), c.AttributeUse(object, key))
			}
			if _, err := c.QueryPath(object, key, false); err != nil {
				t.Errorf("filter %s.%s: %v", object, key, err)
			}
			if _, err := c.CalculationPath(object, key); err != nil {
				t.Errorf("expression %s.%s: %v", object, key, err)
			}
		}
	}
	if c.FieldUse("Deal", "seconds").ComponentOnly || c.FieldUse("Task", "milestone").ComponentOnly ||
		c.FieldUse("Task", "repeat").ComponentOnly || c.FieldUse("Task", "reminderMinutes").ComponentOnly {
		t.Fatal("standalone fields became schedule components")
	}
	d := c.Definitions()
	d.Protection["objects/Deal"].Settings["/settings/taskDeadlineField"] = SettingAccess{}
	restricted, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	if restricted.TaskSchedule("Deal").Deadline != "due" || restricted.ScheduleRole("Deal", "due") != "" || restricted.FieldUse("Deal", "due").ComponentOnly {
		t.Fatal("a hidden setting must retain the internal binding without revealing it")
	}
	for _, invalid := range []string{
		`"scheduleStartField":"name"`, `"scheduleStartField":"from","scheduleEndField":"due"`, `"taskDeadlineField":"noSuchField"`,
		`"scheduleStartField":"from","taskDeadlineField":"from"`, `"scheduleEndField":"until"`, `"scheduleStartField":"due","scheduleDurationField":"day"`,
	} {
		if _, err := load(invalid); err == nil {
			t.Errorf("accepted %s", invalid)
		}
	}
}

func TestGlobalSearchFields(t *testing.T) {
	load := func(fields string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Contact.json": `{"fields":{
				"note":{"type":"rich_text"},"memo":{"type":"short_text"},"description":{"type":"long_text"},
				"phone":{"type":"phone"},"mail":{"type":"email"},"site":{"type":"url"},
				"phones":{"type":"multi_phone"},"mails":{"type":"multi_email"},"sites":{"type":"multi_url"},
				"office":{"type":"contact"},"contacts":{"type":"multi_contact"},"code":{"type":"auto_number"},
				"price":{"type":"currency"},"old":{"type":"short_text","settings":{"archived":true}},
				"internal":{"type":"short_text","settings":{"hidden":true}},
				"disabled":{"type":"short_text","settings":{"query":{"search":false}}}
			},"settings":{"searchFields":` + fields + `}}`,
		}))
	}
	for _, invalid := range []string{`"memo"`, `["name"]`, `["note","note"]`, `["absent"]`, `["price"]`, `["old"]`, `["internal"]`, `["disabled"]`} {
		if _, err := load(invalid); err == nil {
			t.Fatalf("accepted search fields %s", invalid)
		}
	}
	for _, fields := range []string{`[]`, `["note","description","memo","code","phone","mail","site","phones","mails","sites","office","contacts"]`} {
		c, err := load(fields)
		if err != nil {
			t.Fatal(err)
		}
		for object, want := range map[string][]string{
			"Contact": {"code", "contacts", "description", "mail", "mails", "memo", "note", "office", "phone", "phones", "site", "sites"},
			"Task":    {"description", "importedLocationObject", "outcome", "repeatZone"},
		} {
			settings, _ := c.AvailableObjectSettings(object)
			s := settings["searchFields"]
			if s.Kind != "textList" || !slices.Equal(s.Choices, want) {
				t.Fatalf("wrong search fields for %s: %+v", object, s)
			}
		}
	}
}
