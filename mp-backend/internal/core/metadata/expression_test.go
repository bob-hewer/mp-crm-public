package metadata

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/resources"
)

func TestExpressionProgramsPublishedWithMetadata(t *testing.T) {
	const doc = `{"fields":{
 "qty":{"type":"integer","settings":{"query":{"filter":false}}},
 "price":{"type":"decimal"},
 "total":{"type":"expression","settings":{"expressionTemplate":{"source":"{qty} * {price}"}}},
 "label":{"type":"expression","settings":{"expressionTemplate":{"source":"Итого {{ ROUND({total}, 2) }}"}}},
 "discount":{"type":"decimal","settings":{"formula":{"enabled":true,"expression":"{price} * 0.1"}}},
 "unused":{"type":"decimal","settings":{"formula":{"enabled":false,"expression":"{missing}"}}},
 "parent":{"type":"relation"},
 "children":{"type":"relation_many"},
 "sum":{"type":"expression","settings":{"expressionTemplate":{"source":"SUM({children.price})"}}}
 },"relations":{"parent":{"targets":["Item"]},"children":{"targets":["Item"],"inverseOf":"parent"}}}`
	load := func(text string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": text}))
	}
	c, err := load(doc)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(c.Definitions())
	if strings.Contains(string(raw), `"dependencies"`) {
		t.Fatal("generated data leaked into authored definitions")
	}
	expected := map[string]string{"total": "decimal", "label": "text", "sum": "decimal", "discount": "decimal"}
	for _, o := range c.ManagerView().Objects {
		if o.Key != "Item" {
			continue
		}
		for _, f := range o.Fields {
			if f.Program == nil {
				continue
			}
			if f.Program.Result != expected[f.Key] || len(f.Program.Dependencies) == 0 || f.Program.Version != 1 {
				t.Fatalf("%s: %+v", f.Key, f.Program)
			}
			if f.Key == "total" {
				f.Program.Dependencies[0] = "mutated"
				f.Program.Root.Args[0].Path = "mutated"
			}
			delete(expected, f.Key)
		}
	}
	if len(expected) != 0 {
		t.Fatal("missing programs", expected)
	}
	fresh, _ := json.Marshal(c.ManagerView())
	if strings.Contains(string(fresh), "mutated") {
		t.Fatal("program aliases catalog")
	}
	d := c.Definitions()
	p := d.Protection["objects/Item"]
	p.Fields["total"].Settings["/settings/expressionTemplate/source"] = SettingAccess{}
	d.Protection["objects/Item"] = p
	hidden, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range hidden.ManagerView().Objects {
		if o.Key == "Item" {
			for _, f := range o.Fields {
				if f.Key == "total" && f.Program != nil {
					t.Fatal("private source exposed")
				}
			}
		}
	}
	for _, bad := range []string{"{missing}", "{qty} +", "{label}", "{$source.price}", "{children.price}", "SUM({children.children.price})"} {
		_, err := load(strings.Replace(doc, "{qty} * {price}", bad, 1))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Object != "Item" || issue.Code != "invalid_expression" || issue.Field != "total" || issue.Path != "/fields/total/settings/expressionTemplate/source" {
			t.Errorf("%s: %+v %v", bad, issue, err)
		}
	}
}
