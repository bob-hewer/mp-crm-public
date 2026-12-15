package metadata

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func compilerDefinitions() Definitions {
	textType := FieldType{Settings: map[string]SettingDefinition{"label": {Kind: "text"}}, Attributes: []AttributeTemplate{{Role: "value", Kind: "text", Storage: "column"}}}
	timestamp := FieldType{Attributes: []AttributeTemplate{{Role: "value", Kind: "datetime", Storage: "column"}}}
	link := FieldType{Relation: "one", Attributes: []AttributeTemplate{
		{Role: "id", Suffix: "Id", Kind: "uuid", Storage: "reference"},
		{Role: "name", Suffix: "Name", Kind: "text", Storage: "derived"},
	}}
	parent := FieldType{Relation: "parent", Attributes: append(slices.Clone(link.Attributes),
		AttributeTemplate{Role: "type", Suffix: "ParentType", Kind: "text", Storage: "reference"})}
	return Definitions{
		Protection: map[string]ManagerProtection{
			"objects/User":   {ObjectUse: &ObjectUseAccess{Relatable: true}},
			"objects/Ticket": {ObjectUse: &ObjectUseAccess{Relatable: true}},
		},
		FieldTypes: map[string]FieldType{"short_text": textType, "link": link, "parent": parent,
			"createdAt": timestamp, "updatedAt": timestamp, "createdBy": link, "updatedBy": link},
		Objects: map[string]Object{"User": {}, "Ticket": {
			Fields:    map[string]Field{"subject": {Type: "short_text", Settings: map[string]json.RawMessage{"label": json.RawMessage(`"Subject"`)}}, "owner": {Type: "parent"}},
			Relations: map[string]Relation{"owner": {Targets: []string{"User", "Ticket"}}},
			Settings:  map[string]json.RawMessage{"display": json.RawMessage(`{"b":2,"a":10000000000000000001}`)},
		}},
	}
}

func mustCompile(t *testing.T, defs Definitions) *Catalog {
	t.Helper()
	catalog, err := Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	return catalog
}

func TestCompilerAuditAndGeneratedAttributes(t *testing.T) {
	defs := compilerDefinitions()
	catalog := mustCompile(t, defs)
	for object, spec := range catalog.Definitions().Objects {
		for _, audit := range []string{"createdAt", "updatedAt", "createdBy", "updatedBy"} {
			if spec.Fields[audit].Type != audit {
				t.Fatalf("%s.%s: %+v", object, audit, spec.Fields[audit])
			}
		}
		for _, audit := range []string{"createdBy", "updatedBy"} {
			if !slices.Equal(spec.Relations[audit].Targets, []string{"User"}) {
				t.Fatalf("%s.%s targets = %v", object, audit, spec.Relations[audit].Targets)
			}
		}
	}

	want := []Attribute{
		{Key: "createdAt", Field: "createdAt", Role: "value", Kind: "datetime", Storage: "column"},
		{Key: "createdById", Field: "createdBy", Role: "id", Kind: "uuid", Storage: "reference"},
		{Key: "createdByName", Field: "createdBy", Role: "name", Kind: "text", Storage: "derived"},
		{Key: "name", Field: "name", Role: "value", Kind: "text", Storage: "column"},
		{Key: "ownerId", Field: "owner", Role: "id", Kind: "uuid", Storage: "reference"},
		{Key: "ownerName", Field: "owner", Role: "name", Kind: "text", Storage: "derived"},
		{Key: "ownerParentType", Field: "owner", Role: "type", Kind: "text", Storage: "reference"},
		{Key: "subject", Field: "subject", Role: "value", Kind: "text", Storage: "column"},
		{Key: "updatedAt", Field: "updatedAt", Role: "value", Kind: "datetime", Storage: "column"},
		{Key: "updatedById", Field: "updatedBy", Role: "id", Kind: "uuid", Storage: "reference"},
		{Key: "updatedByName", Field: "updatedBy", Role: "name", Kind: "text", Storage: "derived"},
	}
	if got := catalog.Attributes("Ticket"); !slices.Equal(got, want) {
		t.Fatalf("Ticket attributes = %+v", got)
	}
	if got := catalog.Attributes("Unknown"); len(got) != 0 {
		t.Fatalf("unknown object attributes = %+v", got)
	}
	if _, exists := defs.Objects["Ticket"].Fields["createdAt"]; exists {
		t.Fatal("Compile wrote generated fields into source")
	}
}

func TestCompilerSnapshotSurvivesMutableInputsAndCopies(t *testing.T) {
	defs := compilerDefinitions()
	catalog := mustCompile(t, defs)
	before, err := json.Marshal(catalog.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	damage := func(d Definitions) {
		d.Objects["Ticket"].Settings["display"][0] = '!'
		d.Objects["Ticket"].Fields["subject"].Settings["label"][0] = '!'
		d.Objects["Ticket"].Relations["owner"].Targets[0] = "changed"
		d.FieldTypes["short_text"].Attributes[0].Role = "changed"
		delete(d.Objects["Ticket"].Fields, "owner")
		delete(d.Objects, "User")
		delete(d.FieldTypes, "link")
	}
	damage(defs)
	damage(catalog.Definitions())
	attributes := catalog.Attributes("Ticket")
	attributes[0].Key = "changed"
	after, err := json.Marshal(catalog.Definitions())
	if err != nil || string(after) != string(before) || catalog.Attributes("Ticket")[0].Key == "changed" {
		t.Fatalf("snapshot was mutated: %s (%v)", after, err)
	}
}

func TestCompilerDigestNormalizesResolvedDefinitionsAndSettings(t *testing.T) {
	defs := compilerDefinitions()
	catalog := mustCompile(t, defs)
	ticket := defs.Objects["Ticket"]
	ticket.Fields["createdAt"] = Field{Type: "createdAt"}
	ticket.Relations["createdBy"] = Relation{Targets: []string{"User"}}
	ticket.Settings["display"] = json.RawMessage(`{  "a":10000000000000000001, "b" : 2 }`)
	slices.Reverse(ticket.Relations["owner"].Targets)
	other := mustCompile(t, defs)
	if got := other.Digest(); len(got) != 64 || got != catalog.Digest() {
		t.Fatalf("digest changed after equivalent input: %q, %q", catalog.Digest(), got)
	}
	if got := mustCompile(t, catalog.Definitions()); got.Digest() != catalog.Digest() || !reflect.DeepEqual(got.Definitions(), catalog.Definitions()) {
		t.Fatal("resolved definitions are not a fixed point")
	}
	ticket.Settings["display"] = json.RawMessage(`{"a":10000000000000000000,"b":2}`)
	if mustCompile(t, defs).Digest() == catalog.Digest() {
		t.Fatal("digest lost a significant integer setting")
	}
}

func TestCompilerChecksCollisionsWithinOneObject(t *testing.T) {
	for _, key := range []string{"externalId", "legalName"} {
		defs := compilerDefinitions()
		defs.Objects["Ticket"].Fields[key] = Field{Type: "short_text"}
		defs.Objects["User"] = Object{Fields: map[string]Field{"ownerId": {Type: "short_text"}}}
		mustCompile(t, defs)
	}
	for _, collides := range []string{"ownerId", "ownerName", "createdByName"} {
		defs := compilerDefinitions()
		// This field generates only other attributes itself. Its logical key still cannot be shadowed.
		defs.Objects["Ticket"].Fields[collides] = Field{Type: "link"}
		defs.Objects["Ticket"].Relations[collides] = Relation{Targets: []string{"User"}}
		if _, err := Compile(defs); err == nil || !strings.Contains(err.Error(), collides) {
			t.Errorf("collision on %s: %v", collides, err)
		}
	}
	defs := compilerDefinitions()
	defs.FieldTypes["compound"] = FieldType{Attributes: []AttributeTemplate{{Role: "currency", Suffix: "CurrencyId", Kind: "text", Storage: "column"}}}
	defs.FieldTypes["component"] = FieldType{Attributes: []AttributeTemplate{{Role: "id", Suffix: "Id", Kind: "text", Storage: "column"}}}
	defs.Objects["Ticket"].Fields["fee"] = Field{Type: "compound"}
	defs.Objects["Ticket"].Fields["feeCurrency"] = Field{Type: "component"}
	if _, err := Compile(defs); err == nil || !strings.Contains(err.Error(), "feeCurrencyId") {
		t.Errorf("generated attribute collision: %v", err)
	}
}

func TestCompilerRejectsInvalidDefinitions(t *testing.T) {
	type mutation func(Definitions)
	cases := map[string]mutation{
		"missing User":   func(d Definitions) { delete(d.Objects, "User") },
		"unknown type":   func(d Definitions) { d.Objects["Ticket"].Fields["amount"] = Field{Type: "missing"} },
		"unknown target": func(d Definitions) { d.Objects["Ticket"].Relations["owner"] = Relation{Targets: []string{"Unknown"}} },
		"duplicate target": func(d Definitions) {
			d.Objects["Ticket"].Relations["owner"] = Relation{Targets: []string{"User", "User"}}
		},
		"missing targets":                           func(d Definitions) { d.Objects["Ticket"].Relations["owner"] = Relation{} },
		"orphan relation":                           func(d Definitions) { d.Objects["Ticket"].Relations["other"] = Relation{Targets: []string{"User"}} },
		"relation on scalar":                        func(d Definitions) { d.Objects["Ticket"].Relations["subject"] = Relation{Targets: []string{"User"}} },
		"missing relation":                          func(d Definitions) { delete(d.Objects["Ticket"].Relations, "owner") },
		"fixed relation with multiple target types": func(d Definitions) { d.Objects["Ticket"].Fields["owner"] = Field{Type: "link"} },
		"audit field type":                          func(d Definitions) { d.Objects["Ticket"].Fields["createdAt"] = Field{Type: "short_text"} },
		"audit relation target": func(d Definitions) {
			d.Objects["Ticket"].Relations["updatedBy"] = Relation{Targets: []string{"Ticket"}}
		},
		"timestamp template": func(d Definitions) { d.FieldTypes["createdAt"] = d.FieldTypes["short_text"] },
		"author template":    func(d Definitions) { d.FieldTypes["updatedBy"] = d.FieldTypes["parent"] },
		"invalid object key": func(d Definitions) { d.Objects["Bad-Key"] = Object{} },
		"invalid type key":   func(d Definitions) { d.FieldTypes["bad.type"] = d.FieldTypes["short_text"] },
		"invalid field key":  func(d Definitions) { d.Objects["Ticket"].Fields["BadName"] = Field{Type: "short_text"} },
		"field settings JSON": func(d Definitions) {
			d.Objects["Ticket"].Fields["subject"].Settings["label"] = json.RawMessage("[] {}")
		},
	}
	for _, reserved := range []string{"parentType", "parentTypes", "customParentType", "customParentTypes"} {
		cases["reserved "+reserved] = func(d Definitions) { d.Objects["Ticket"].Fields[reserved] = Field{Type: "short_text"} }
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			change(defs)
			if c, err := Compile(defs); err == nil || c != nil {
				t.Fatalf("accepted invalid definitions: %v", err)
			}
		})
	}
}

func TestCompilerRejectsInvalidUnusedFieldType(t *testing.T) {
	good := AttributeTemplate{Role: "value", Kind: "text", Storage: "column"}
	for name, spec := range map[string]FieldType{
		"empty":                             {},
		"unknown kind":                      {Attributes: []AttributeTemplate{{Role: "value", Kind: "unknown", Storage: "column"}}},
		"unknown storage":                   {Attributes: []AttributeTemplate{{Role: "value", Kind: "text", Storage: "virtual"}}},
		"unknown cardinality":               {Relation: "several", Attributes: []AttributeTemplate{good}},
		"duplicate role":                    {Attributes: []AttributeTemplate{good, {Role: "value", Suffix: "Label", Kind: "text", Storage: "derived"}}},
		"duplicate suffix":                  {Attributes: []AttributeTemplate{good, {Role: "display", Kind: "text", Storage: "derived"}}},
		"malformed suffix":                  {Attributes: []AttributeTemplate{{Role: "value", Suffix: "bad_key", Kind: "text", Storage: "column"}}},
		"invalid role":                      {Attributes: []AttributeTemplate{{Role: "bad-role", Kind: "text", Storage: "column"}}},
		"scalar discriminator":              {Attributes: []AttributeTemplate{{Role: "custom", Suffix: "ChildParentTypes", Kind: "json", Storage: "column"}}},
		"reference without relation":        {Attributes: []AttributeTemplate{{Role: "id", Suffix: "Id", Kind: "uuid", Storage: "reference"}}},
		"missing reference identity":        {Relation: "one", Attributes: []AttributeTemplate{good}},
		"missing polymorphic discriminator": {Relation: "parent", Attributes: compilerDefinitions().FieldTypes["link"].Attributes},
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			defs.FieldTypes["extra"] = spec
			if c, err := Compile(defs); err == nil || c != nil {
				t.Fatalf("accepted invalid field type: %v", err)
			}
		})
	}
}

func TestCompilerPluralRelationAttributeShapes(t *testing.T) {
	defs := compilerDefinitions()
	plural := FieldType{Relation: "many", Attributes: []AttributeTemplate{
		{Role: "id", Suffix: "Ids", Kind: "json", Storage: "reference"},
		{Role: "name", Suffix: "Names", Kind: "json", Storage: "derived"},
	}}
	poly := FieldType{Relation: "parents", Attributes: append(slices.Clone(plural.Attributes),
		AttributeTemplate{Role: "type", Suffix: "ParentTypes", Kind: "json", Storage: "reference"})}
	defs.FieldTypes["links"] = plural
	defs.FieldTypes["parents"] = poly
	ticket := defs.Objects["Ticket"]
	ticket.Fields["watchers"] = Field{Type: "links"}
	ticket.Relations["watchers"] = Relation{Targets: []string{"User"}}
	ticket.Fields["related"] = Field{Type: "parents"}
	ticket.Relations["related"] = Relation{Targets: []string{"Ticket", "User"}}
	attrs := mustCompile(t, defs).Attributes("Ticket")
	for _, want := range []Attribute{
		{Key: "watchersIds", Field: "watchers", Role: "id", Kind: "json", Storage: "reference"},
		{Key: "watchersNames", Field: "watchers", Role: "name", Kind: "json", Storage: "derived"},
		{Key: "relatedParentTypes", Field: "related", Role: "type", Kind: "json", Storage: "reference"},
	} {
		if !slices.Contains(attrs, want) {
			t.Errorf("missing %+v", want)
		}
	}
}

func TestCompilerDistinguishesResultTemplatesFromExecutableFields(t *testing.T) {
	defs := compilerDefinitions()
	defs.FieldTypes["lookup"] = FieldType{Attributes: []AttributeTemplate{{Role: "value", Kind: "result", Storage: "derived"}}}
	mustCompile(t, defs)
	defs.Objects["Ticket"].Fields["summary"] = Field{Type: "lookup"}
	catalog := mustCompile(t, defs)
	if !slices.Contains(catalog.Attributes("Ticket"), Attribute{Key: "summary", Field: "summary", Role: "value", Kind: "result", Storage: "derived"}) {
		t.Fatal("derived result descriptor was lost")
	}
	defs = compilerDefinitions()
	defs.FieldTypes["lookup"] = FieldType{Attributes: []AttributeTemplate{{Role: "value", Kind: "result", Storage: "column"}}}
	if _, err := Compile(defs); err == nil {
		t.Fatal("accepted a persisted result template")
	}
}

func TestCompilerRejectsUnsupportedAuditAndReservedAttributes(t *testing.T) {
	for name, mutate := range map[string]func(Definitions){
		"extra audit timestamp": func(d Definitions) { d.Objects["Ticket"].Fields["completedAt"] = Field{Type: "createdAt"} },
		"audit settings": func(d Definitions) {
			d.Objects["Ticket"].Fields["updatedAt"] = Field{Type: "updatedAt", Settings: map[string]json.RawMessage{"required": json.RawMessage("false")}}
		},
		"extra audit author attribute": func(d Definitions) {
			f := d.FieldTypes["createdBy"]
			f.Attributes = append(slices.Clone(f.Attributes), AttributeTemplate{Role: "extra", Kind: "text", Storage: "column", Suffix: "Extra"})
			d.FieldTypes["createdBy"] = f
		},
		"reserved name assembled across boundary": func(d Definitions) {
			d.FieldTypes["typed"] = FieldType{Attributes: []AttributeTemplate{{Role: "type", Suffix: "Type", Kind: "text", Storage: "column"}}}
			d.Objects["Ticket"].Fields["parent"] = Field{Type: "typed"}
		},
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			mutate(defs)
			if _, err := Compile(defs); err == nil {
				t.Fatal("invalid audit/discriminator definition accepted")
			}
		})
	}
}

func TestCompilerBoundsLogicalAndGeneratedIdentifiers(t *testing.T) {
	long := strings.Repeat("a", 129)
	for name, mutate := range map[string]func(Definitions){
		"object":    func(d Definitions) { d.Objects["A"+long] = Object{} },
		"fieldType": func(d Definitions) { d.FieldTypes[long] = d.FieldTypes["short_text"] },
		"field":     func(d Definitions) { d.Objects["Ticket"].Fields[long] = Field{Type: "short_text"} },
		"role":      func(d Definitions) { f := d.FieldTypes["short_text"]; f.Attributes[0].Role = long },
		"suffix":    func(d Definitions) { f := d.FieldTypes["short_text"]; f.Attributes[0].Suffix = "A" + long },
		"generated attribute": func(d Definitions) {
			field := strings.Repeat("a", 128)
			d.Objects["Ticket"].Fields[field] = Field{Type: "link"}
			d.Objects["Ticket"].Relations[field] = Relation{Targets: []string{"Ticket"}}
		},
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			mutate(defs)
			if _, err := Compile(defs); err == nil {
				t.Fatal("overlong identifier accepted")
			}
		})
	}
}

func TestCompilerRawSettingsUseStrictJSON(t *testing.T) {
	for name, raw := range map[string]json.RawMessage{"duplicate keys": json.RawMessage(`{"a":1,"\u0061":2}`), "invalid UTF-8": json.RawMessage{'"', 0xff, '"'}} {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			defs.Objects["Ticket"].Settings["example"] = raw
			if _, err := Compile(defs); err == nil {
				t.Fatal("invalid raw setting accepted")
			}
		})
	}
}

func TestCompilerRelationShapeAndCollectionCardinality(t *testing.T) {
	for name, mutate := range map[string]func(Definitions){
		"two cardinality declarations": func(d Definitions) { f := d.FieldTypes["link"]; f.Collection = true; d.FieldTypes["link"] = f },
		"factory relation with extra roles": func(d Definitions) {
			f := d.FieldTypes["link"]
			f.Attributes = append(slices.Clone(f.Attributes), AttributeTemplate{Role: "extra", Kind: "text", Storage: "column", Suffix: "Extra"})
			d.FieldTypes["relation"] = f
		},
		"factory relation cardinality changed": func(d Definitions) { d.FieldTypes["relation_many"] = d.FieldTypes["link"] },
		"extra storage for references": func(d Definitions) {
			f := d.FieldTypes["link"]
			f.Attributes = append(slices.Clone(f.Attributes), AttributeTemplate{Role: "extra", Kind: "text", Storage: "reference", Suffix: "Extra"})
			d.FieldTypes["custom"] = f
		},
		"component key": func(d Definitions) {
			f := d.FieldTypes["link"]
			f.Component = strings.Repeat("x", 129)
			d.FieldTypes["link"] = f
		},
		"plural wire role collision": func(d Definitions) {
			f := FieldType{Relation: "parents", Attributes: []AttributeTemplate{
				{Role: "id", Suffix: "Ids", Kind: "json", Storage: "reference"}, {Role: "type", Suffix: "ParentTypes", Kind: "json", Storage: "reference"},
				{Role: "name", Suffix: "Names", Kind: "json", Storage: "derived"}, {Role: "parentType", Suffix: "Extra", Kind: "text", Storage: "column"}}}
			d.FieldTypes["custom"] = f
		},
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerDefinitions()
			mutate(defs)
			if _, err := Compile(defs); err == nil {
				t.Fatal("invalid field type accepted")
			}
		})
	}
}

func TestCompilerChecksRelationTargetEligibilityIndependentlyOfObjectVisibility(t *testing.T) {
	defs := compilerDefinitions()
	// User is neither listable nor navigable here. Its explicit target permission
	// still permits the audit and polymorphic links.
	mustCompile(t, defs)
	for _, target := range []string{"Ticket", "User"} {
		d := compilerDefinitions()
		d.Protection["objects/"+target] = ManagerProtection{ObjectUse: &ObjectUseAccess{Visible: true, Navigation: true}}
		if _, err := Compile(d); err == nil || !strings.Contains(err.Error(), target) {
			t.Errorf("ineligible relation target %s accepted: %v", target, err)
		}
	}
	defs.Protection = nil
	if _, err := Compile(defs); err == nil {
		t.Fatal("missing policy allowed a relation to User")
	}
}
