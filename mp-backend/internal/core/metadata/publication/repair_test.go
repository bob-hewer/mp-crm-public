package publication

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"mpcrm/resources"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
)

func TestRepairPiece(t *testing.T) {
	previous := []byte(`{"FormatVersion":1,"RevisionVersion":1,"rules":[{"a/b~":1}],"label":"old"}`)
	for _, tc := range []struct{ name, raw, path, want string }{
		{"escape", `{"rules":[{"a/b~":false}],"label":"new"}`, "/rules/0/a~1b~0", `{"rules":[{"a/b~":1}],"label":"new"}`},
		{"new item", `{"rules":[{"a/b~":1},42],"label":"new"}`, "/rules/1", `{"rules":[{"a/b~":1}],"label":"new"}`},
		{"shifted array", `{"rules":[{"other":true},{"a/b~":1}]}`, "/rules/0/other", ""},
		{"changed unkeyed item", `{"rules":[{"a/b~":false,"sibling":1}]}`, "/rules/0/a~1b~0", ""},
		{"missing member", `{"rules":[{}]}`, "/rules/0/a~1b~0", `{"rules":[{"a/b~":1}]}`},
		{"new member", `{"new":true,"label":"new"}`, "/new", `{"label":"new"}`},
		{"syntax", "{broken", "", string(previous)},
		{"non object", "[]", "", string(previous)},
		{"duplicate", `{"a":1,"a":2}`, "", ""},
		{"unlocated semantic", `{"valid":"json"}`, "", ""},
		{"invalid pointer", `{"rules":["bad"]}`, "/rules/00", ""},
		{"invalid escape", `{"rules":[{}]}`, "/rules/0/a~2b", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cause := errors.New("invalid")
			if tc.path != "" {
				cause = metadata.AtSourcePath(tc.path, cause)
			}
			got, err := repairPiece("definition/objects/Invoice.json", []byte(tc.raw), previous, cause)
			if tc.want == "" {
				if err == nil {
					t.Fatalf("ambiguous repair produced %s", got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var actual, expected any
			if json.Unmarshal(got, &actual) != nil || json.Unmarshal([]byte(tc.want), &expected) != nil || !reflect.DeepEqual(actual, expected) {
				t.Fatalf("got %s, expected %s", got, tc.want)
			}
		})
	}
	if _, err := repairPiece("definition/objects/Invoice.json", []byte(`{"FormatVersion":2}`), previous, metadata.ErrUnsupportedFormat); !errors.Is(err, metadata.ErrUnsupportedFormat) {
		t.Errorf("unknown version must fail without repair: %v", err)
	}
}

type manualSources struct {
	Instance
	fs.FS
}

func (m manualSources) ReadSources(f func(fs.FS) error) error { return f(m.FS) }

func TestRepairOfAcceptedManualSources(t *testing.T) {
	for _, tc := range []struct{ name, file, prior, current, want string }{
		{"reordered numeric groups", "definition/objects/Invoice.json",
			`{"fields":{"a":{"type":"integer"},"b":{"type":"integer"}},"settings":{"indexes":{"groups":[{"id":91,"fields":["name","a"],"unique":true},{"id":42,"fields":["name","b"],"unique":true}]}}}`,
			`{"fields":{"a":{"type":"integer"},"b":{"type":"integer"}},"settings":{"indexes":{"groups":[{"id":42,"fields":["b","name"],"unique":true},{"id":91,"fields":["name","a"],"unique":"bad"}]}}}`,
			`{"fields":{"a":{"type":"integer"},"b":{"type":"integer"}},"settings":{"indexes":{"groups":[{"id":42,"fields":["b","name"],"unique":true},{"id":91,"fields":["name","a"],"unique":true}]}}}`},
		{"nested enum option", "definition/objects/Invoice.json", `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"paid","label":"Paid","active":true}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"paid","label":"Settled","active":false,"order":"invalid"}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"paid","label":"Settled","active":false}]}}}}`},
		{"reordered options", "definition/objects/Invoice.json", `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"open","label":"Open","active":true},{"key":"closed","label":"Closed","active":false}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"closed","label":"Closed","active":false},{"key":"open","label":"Renamed","active":"bad"}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"closed","label":"Closed","active":false},{"key":"open","label":"Renamed","active":true}]}}}}`},
		{"damaged option identity", "definition/objects/Invoice.json", `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"open","label":"Open"},{"key":"closed","label":"Closed"}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"options":[{"key":"closed","label":"Closed"},{"key":"invalid key","label":"Open"}]}}}}`, ""},
		{"reordered unkeyed settings", "definition/objects/Invoice.json", `{"fields":{"state":{"type":"enum","settings":{"optionRules":[{"conditions":[],"optionKeys":["open"]},{"conditions":[],"optionKeys":["closed"]}]}}}}`, `{"fields":{"state":{"type":"enum","settings":{"optionRules":[{"conditions":[],"optionKeys":["closed"]},{"conditions":[],"optionKeys":true}]}}}}`, ""},
		{"type setting bound", "definition/field-types/custom_int.json", `{"attributes":[{"role":"value","kind":"integer","storage":"column","suffix":""}],"settings":{"limit":{"kind":"integer","minimum":1}}}`, `{"attributes":[{"role":"value","kind":"integer","storage":"column","suffix":""}],"settings":{"limit":{"kind":"integer","minimum":"bad","maximum":9}}}`, `{"attributes":[{"role":"value","kind":"integer","storage":"column","suffix":""}],"settings":{"limit":{"kind":"integer","minimum":1,"maximum":9}}}`},
		{"grouped object ACL", "acl/objects/User.json", `{"general":{"read":{"all":{"fieldAccess":{"name":"own"}}}}}`, `{"general":{"read":{"all":{"fieldAccess":{"name":{},"login":"none"}}}}}`, `{"general":{"read":{"all":{"fieldAccess":{"name":"own","login":"none"}}}}}`},
		{"grouped file ACL", "acl/files/files.json", `{"general":{"read":{}}}`, `{"general":{"read":42,"create":null}}`, `{"general":{"read":{},"create":null}}`},
		{"ambiguous enum duplicates", "definition/objects/Invoice.json", `{}`, `{"fields":{"state":{"type":"enum","settings":{"options":["paid","paid"]}}}}`, ""},
		{"unknown format", "definition/objects/Invoice.json", `{}`, `{"FormatVersion":50}`, ""},
		{"unaccepted broken file", "definition/objects/NewObject.json", "", "{broken", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			observed := map[string][]byte{tc.file: []byte(tc.current)}
			s := sources{factory: resources.Factory(), instance: manualSources{FS: fstest.MapFS{tc.file: &fstest.MapFile{Data: observed[tc.file]}}}, sourceImages: sourceImages{observed: observed, overlay: map[string][]byte{}, prior: map[string][]byte{}}}
			if tc.prior != "" {
				s.prior[tc.file] = []byte(tc.prior)
			}
			err := s.repair()
			if string(s.observed[tc.file]) != tc.current {
				t.Fatal("observed image was changed")
			}
			if tc.want == "" {
				if err == nil || len(s.overlay) > 0 {
					t.Fatalf("ambiguous or unaccepted edit repaired: %s (%v)", s.overlay, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var got, want any
			if json.Unmarshal(s.overlay[tc.file], &got) != nil || json.Unmarshal([]byte(tc.want), &want) != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("repair = %s want %s", s.overlay[tc.file], tc.want)
			}
		})
	}
}

func TestRejectedManualSourceLogsReasonWithoutInput(t *testing.T) {
	var out bytes.Buffer
	writer := log.Writer()
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(writer) })
	path := "definition/objects/Invoice.json"
	raw := []byte(`{"fields":{"state":{"type":"private-submitted-value"}}}`)
	s := sources{factory: resources.Factory(), instance: manualSources{FS: fstest.MapFS{path: &fstest.MapFile{Data: raw}}}, sourceImages: sourceImages{observed: map[string][]byte{path: raw}, overlay: map[string][]byte{}}}
	if err := s.repair(); err == nil {
		t.Fatal("unaccepted manual change published")
	}
	msg := out.String()
	if !strings.Contains(msg, path) || !strings.Contains(msg, "no_accepted_copy") || strings.Contains(msg, "private-submitted-value") {
		t.Fatalf("unexpected repair diagnostic %q", msg)
	}
}

func TestManualRoleRepairRetainsValidSiblingAndRecoversOwnerField(t *testing.T) {
	f := resources.Factory()
	raw, err := fs.ReadFile(f, metadata.GeneralRoleTemplatePath)
	if err != nil {
		t.Fatal(err)
	}
	var file map[string]any
	if err = json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	object := file["objects"].(map[string]any)
	old := object["ownerField"]
	object["ownerField"] = "not a field"
	object["actions"].(map[string]any)["read"] = "own"
	damaged, err := json.Marshal(file)
	if err != nil {
		t.Fatal(err)
	}
	path := metadata.GeneralRoleTemplatePath
	s := sources{factory: f, instance: manualSources{FS: fstest.MapFS{path: {Data: damaged}}}, sourceImages: sourceImages{observed: map[string][]byte{path: damaged}, overlay: map[string][]byte{}, prior: map[string][]byte{path: raw}}}
	if err = s.repair(); err != nil {
		t.Fatal(err)
	}
	repaired, err := metadata.DecodeRoleDefinition("general", s.overlay[path])
	if err != nil || repaired.Objects.OwnerField != old || repaired.Objects.Actions["read"] != "own" {
		t.Fatal("failed targeted role repair", repaired, err)
	}
}
