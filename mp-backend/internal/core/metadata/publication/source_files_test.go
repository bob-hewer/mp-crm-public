package publication

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func (m manualSources) HasCustom() bool { return m.FS != nil }

func TestObjectColorUpgradePreservesCurrentEditsAndAdvancesOnce(t *testing.T) {
	const path = "definition/objects/Invoice.json"
	const original = `{"FormatVersion":1,"RevisionVersion":7,"settings":{"label":"Invoice","color":"#3b82f6"}}`
	for _, tt := range []struct{ name, observed, label, color string }{
		{"unchanged", original, "Invoice", "blue"},
		{"manual edit", `{"settings":{"label":"Revised","color":"#3b82f6"}}`, "Revised", "blue"},
		{"manual color", `{"settings":{"label":"Edited","color":"#ff2056"}}`, "Edited", "rose"},
		{"repair only invalid color", `{"settings":{"label":"Corrected","color":"invalid"}}`, "Corrected", "blue"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			observed := map[string][]byte{path: []byte(tt.observed)}
			s := sources{factory: resources.Factory(), instance: manualSources{FS: fstest.MapFS{path: {Data: observed[path]}}},
				sourceImages: sourceImages{prior: map[string][]byte{path: []byte(original)}, observed: observed, overlay: map[string][]byte{}}}
			upgrades, err := s.sourceUpgrades()
			if err != nil || (tt.observed == original) != (upgrades.count() == 1) {
				t.Fatalf("check: %v, %v", upgrades, err)
			}
			c, changes, err := s.publicationInputs()
			if err != nil {
				t.Fatal(err)
			}
			if got := c.Definitions().Objects["Invoice"].Settings["color"]; string(got) != `"`+tt.color+`"` {
				t.Fatalf("catalog color %s", got)
			}
			next, err := s.versionChanges(&changes)
			if err != nil || string(observed[path]) != tt.observed || string(s.prior[path]) != original {
				t.Fatalf("staging changed a source: %v", err)
			}
			doc, _, rev, err := metadata.DecodeSourceFile(path, next[path])
			settings, _ := doc["settings"].(map[string]any)
			if err != nil || rev != 8 || settings["label"] != tt.label || settings["color"] != tt.color {
				t.Fatalf("versioned source %s: %v", next[path], err)
			}
			applied := sources{sourceImages: sourceImages{observed: next, prior: next}}
			if repeat, err := applied.sourceUpgrades(); err != nil || repeat.count() != 0 {
				t.Fatalf("upgrade repeated: %v, %v", repeat, err)
			}
		})
	}
}

func TestObjectColorUpgradeSharesTheCatalogReplacement(t *testing.T) {
	const path = "definition/objects/Invoice.json"
	const id = "39d064f5-04b4-4159-8c86-3d4d52577902"
	const list = `[{"color":"#3b82f6","key":"blue"}]`
	files := map[string][]byte{
		path:                            []byte(`{"FormatVersion":1,"RevisionVersion":5,"settings":{"color":"#3b82f6","optionCatalogs":{"` + id + `":` + list + `}}}`),
		"definition/objects/Order.json": []byte(`{"settings":{"color":"#12Ab4C"},"fields":{"status":{"settings":{"options":` + list + `}}}}`),
	}
	s := sources{sourceImages: sourceImages{prior: files, observed: files}}
	ch, err := s.sourceUpgrades()
	if err != nil || ch.count() != 2 || !bytes.Contains(ch.Objects["Invoice"], []byte(`"color":"blue"`)) ||
		bytes.Contains(ch.Objects["Invoice"], []byte("optionCatalogs")) || !bytes.Contains(ch.Catalogs[id], []byte(list)) {
		t.Fatalf("objects %s, catalogs %s: %v", ch.Objects, ch.Catalogs, err)
	}
	s.observed = map[string][]byte{path: []byte(`{}`)}
	if _, err := s.sourceUpgrades(); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatalf("overwrote a changed legacy catalog source: %v", err)
	}
}

func TestFileRevisionCountsAcceptedChangesAndWraps(t *testing.T) {
	for _, tt := range []struct {
		name, prior, proposed string
		want                  int
	}{
		{"first", "", "{}", 1},
		{"change", `{"FormatVersion":1,"RevisionVersion":4}`, `{"RevisionVersion":99,"a":true}`, 5},
		{"noop", `{"FormatVersion":1,"RevisionVersion":65535,"a":true}`, `{ "a": true }`, 65535},
		{"wrap", `{"FormatVersion":1,"RevisionVersion":65535}`, `{"a":1}`, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var prior []byte
			if tt.prior != "" {
				prior = []byte(tt.prior)
			}
			next, err := versionFile("definition/objects/Invoice.json", []byte(tt.proposed), prior)
			if err != nil {
				t.Fatal(err)
			}
			d := json.NewDecoder(bytes.NewReader(next))
			d.Token()
			for _, expected := range []any{"FormatVersion", float64(1), "RevisionVersion", float64(tt.want)} {
				got, err := d.Token()
				if err != nil || got != expected {
					t.Fatalf("expected %v, got %v in %s", expected, got, next)
				}
			}
		})
	}
}

func TestOnlyNamedObjectPoliciesUseVersionTwo(t *testing.T) {
	raw := []byte(`{"FormatVersion":2,"general":{}}`)
	prior := []byte(`{"FormatVersion":1,"RevisionVersion":17,"general":{}}`)
	next, err := versionFile("acl/objects/Invoice.json", raw, prior)
	if err != nil || !bytes.Contains(next, []byte(`"RevisionVersion": 18`)) || !bytes.Contains(next, []byte(`"FormatVersion": 2`)) {
		t.Fatalf("upgrade %s: %v", next, err)
	}
	for _, f := range []string{"acl/objects/_defaults.json", "acl/admin/jobs.json", "acl/files/files.json", "definition/objects/Invoice.json", "protection/objects/User.json", "acl/roles/general.json"} {
		if _, err := versionFile(f, raw, nil); err == nil {
			t.Errorf("%s unexpectedly accepted ACL v2", f)
		}
	}
}

func TestAcceptedObjectPolicyCannotReinterpretGeneralAsAnInheritedDelta(t *testing.T) {
	const file = "acl/objects/Invoice.json"
	prior := []byte(`{"FormatVersion":2,"RevisionVersion":3,"general":{}}`)
	for _, raw := range []string{`{"general":{}}`, `{"FormatVersion":1,"general":{}}`} {
		f := fileOverlay{observed: map[string][]byte{file: []byte(raw)}, prior: map[string][]byte{file: prior}}
		_, err := f.ReadFile(file)
		var pe *metadata.SourcePathError
		if !errors.As(err, &pe) || pe.Path != "/FormatVersion" {
			t.Fatalf("missing downgrade protection for %s: %v", raw, err)
		}
		fixed, err := repairPiece(file, []byte(raw), prior, err)
		if err != nil {
			t.Fatal(err)
		}
		body, format, _, err := metadata.DecodeSourceFile(file, fixed)
		policy, ok := body["general"].(map[string]any)
		if err != nil || format != 2 || !ok || len(policy) != 0 {
			t.Fatalf("repaired grant %s: %v", fixed, err)
		}
	}
}
