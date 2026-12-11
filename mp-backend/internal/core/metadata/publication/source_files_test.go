package publication

import (
	"bytes"
	"encoding/json"
	"errors"
	"mpcrm/internal/core/metadata"
	"testing"
)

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
