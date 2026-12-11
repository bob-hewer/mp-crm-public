package resources_test

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"strings"
	"testing"

	"mpcrm/resources"
)

// Editors and tooling can inspect the revision without decoding the document.
func TestFactoryMetadataStartsWithFormatAndRevision(t *testing.T) {
	root := resources.Factory()
	err := fs.WalkDir(root, ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".json") {
			return err
		}
		raw, err := fs.ReadFile(root, path)
		if err != nil {
			return err
		}
		d := json.NewDecoder(bytes.NewReader(raw))
		_, _ = d.Token()
		key, _ := d.Token()
		value, _ := d.Token()
		key2, _ := d.Token()
		value2, _ := d.Token()
		format := float64(1)
		if strings.HasPrefix(path, "acl/objects/") && path != "acl/objects/_defaults.json" {
			format = 2
		}
		rev, ok := value2.(float64)
		if key != "FormatVersion" || value != format || key2 != "RevisionVersion" || !ok || rev < 1 || rev > 65535 || float64(uint16(rev)) != rev {
			t.Errorf("%s: expected FormatVersion and RevisionVersion as first two members", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
