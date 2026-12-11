package metadata

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var baseSaveRevision = strings.Repeat("a", 64)
var newSaveRevision = strings.Repeat("b", 64)

func saveFixture(t *testing.T) (string, string, string, map[string]json.RawMessage) {
	t.Helper()
	dir, state := t.TempDir(), t.TempDir()
	if err := os.Chmod(state, 0700); err != nil {
		t.Fatal(err)
	}
	objects := filepath.Join(dir, "definition", "objects")
	if err := os.MkdirAll(objects, 0770); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(objects, "Lead.json"), []byte("{}\n"), 0640); err != nil {
		t.Fatal(err)
	}
	return dir, state, objects, map[string]json.RawMessage{"Lead": json.RawMessage("{ \"fields\":{} }\n"), "Note": json.RawMessage("{}\n")}
}

func stageSave(dir, state, base, next string, changes sourceChanges) error {
	return stageChecked(dir, state, base, next, changes, nil)
}

func stageObjectSave(dir, state, base, next string, docs map[string]json.RawMessage) error {
	return stageSave(dir, state, base, next, sourceChanges{Objects: docs})
}

func TestObjectSaveCommitsOnlyAcceptedRevision(t *testing.T) {
	for _, accepted := range []bool{false, true} {
		t.Run(map[bool]string{false: "rollback", true: "commit"}[accepted], func(t *testing.T) {
			dir, state, obj, docs := saveFixture(t)
			if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err != nil {
				t.Fatal(err)
			}
			if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err == nil {
				t.Fatal("overwrote a pending journal")
			}
			if pending, err := hasObjectSave(state); err != nil || !pending {
				t.Fatal(pending, err)
			}
			if got, _ := os.ReadFile(filepath.Join(obj, "Lead.json")); string(got) != "{}\n" {
				t.Fatal("stage changed the original")
			}
			if _, err := os.Lstat(filepath.Join(obj, "Note.json")); !os.IsNotExist(err) {
				t.Fatal("stage created a live object", err)
			}
			rev := baseSaveRevision
			if accepted {
				rev = newSaveRevision
			}
			for range 2 {
				if err := recoverObjectSave(dir, state, rev); err != nil {
					t.Fatal(err)
				}
			}
			if pending, err := hasObjectSave(state); err != nil || pending {
				t.Fatal(pending, err)
			}
			if !accepted {
				if got, _ := os.ReadFile(filepath.Join(obj, "Lead.json")); string(got) != "{}\n" {
					t.Fatal("rollback lost original")
				}
				if _, err := os.Lstat(filepath.Join(obj, "Note.json")); !os.IsNotExist(err) {
					t.Fatal("rollback wrote a file", err)
				}
				return
			}
			for key, want := range docs {
				path := filepath.Join(obj, key+".json")
				got, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(got, want) {
					t.Fatalf("%s = %q, %v", key, got, err)
				}
			}
			info, err := os.Stat(filepath.Join(obj, "Note.json"))
			if err != nil || info.Mode().Perm()&0660 != 0660 {
				t.Fatal("new file must remain editable by the installation group", info, err)
			}
		})
	}
}

func TestObjectSaveRefusesConflictAndResumesPartialBatch(t *testing.T) {
	dir, state, obj, docs := saveFixture(t)
	if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, strings.Repeat("c", 64)); err == nil {
		t.Fatal("accepted unrelated DB revision")
	}
	if err := os.WriteFile(filepath.Join(obj, "Lead.json"), docs["Lead"], 0660); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(obj, "Note.json"), []byte("external edit"), 0660); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err == nil {
		t.Fatal("overwrote external edit")
	}
	if got, _ := os.ReadFile(filepath.Join(obj, "Note.json")); string(got) != "external edit" {
		t.Fatal("external edit lost")
	}
	if ok, err := hasObjectSave(state); err != nil || !ok {
		t.Fatal("lost recoverable journal", ok, err)
	}
	if err := os.Remove(filepath.Join(obj, "Note.json")); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(obj, "Note.json")); !bytes.Equal(got, docs["Note"]) {
		t.Fatal("unrecovered object", got)
	}
}

func TestObjectSaveRefusesUnsafePathsAndMalformedSource(t *testing.T) {
	for _, kind := range []string{"escape", "object symlink", "directory symlink", "metadata root symlink", "state symlink", "invalid key", "duplicate", "revision"} {
		t.Run(kind, func(t *testing.T) {
			dir, state, obj, docs := saveFixture(t)
			base := baseSaveRevision
			switch kind {
			case "escape":
				docs["../Expense"] = json.RawMessage("{}")
			case "object symlink":
				if err := os.Symlink(filepath.Join(obj, "Lead.json"), filepath.Join(obj, "Note.json")); err != nil {
					t.Fatal(err)
				}
			case "directory symlink":
				if err := os.Rename(obj, obj+"-old"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("objects-old", obj); err != nil {
					t.Fatal(err)
				}
			case "metadata root symlink":
				link := filepath.Join(t.TempDir(), "custom")
				if err := os.Symlink(dir, link); err != nil {
					t.Fatal(err)
				}
				dir = link
			case "state symlink":
				link := filepath.Join(t.TempDir(), "state")
				if err := os.Symlink(state, link); err != nil {
					t.Fatal(err)
				}
				state = link
			case "invalid key":
				docs["lower"] = json.RawMessage("{}")
			case "duplicate":
				docs["Note"] = json.RawMessage(`{"x":1,"x":2}`)
			case "revision":
				base = "not-a-digest"
			}
			if err := stageObjectSave(dir, state, base, newSaveRevision, docs); err == nil {
				t.Fatal("accepted unsafe save")
			}
		})
	}
}

func TestObjectSaveRejectsCorruptJournalAndDifferentInstance(t *testing.T) {
	dir, state, _, docs := saveFixture(t)
	if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(t.TempDir(), state, newSaveRevision); err == nil {
		t.Fatal("applied to a different directory")
	}
	entries, err := os.ReadDir(state)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	p := filepath.Join(state, entries[0].Name())
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	ix := bytes.Index(b, []byte("Lead"))
	if ix < 0 {
		t.Fatal("expected journal object name")
	}
	copy(b[ix:], "Bead")
	if err = os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err == nil {
		t.Fatal("replayed silently altered journal")
	}
	if pending, err := hasObjectSave(state); err != nil || !pending {
		t.Fatal("discarded evidence", pending, err)
	}
}

func TestObjectSaveCreatesSharedObjectDirectories(t *testing.T) {
	dir, state := t.TempDir(), t.TempDir()
	if err := os.Chmod(state, 0700); err != nil {
		t.Fatal(err)
	}
	if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, map[string]json.RawMessage{"Note": json.RawMessage("{}")}); err != nil {
		t.Fatal(err)
	}
	for _, sub := range []string{"definition", "definition/objects"} {
		info, err := os.Stat(filepath.Join(dir, sub))
		if err != nil || !info.IsDir() || info.Mode().Perm()&0070 != 0070 {
			t.Fatal(sub, info, err)
		}
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
}

func TestObjectSaveRejectsUnwritableDirectoryBeforeApply(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory write permissions")
	}
	dir, state, objects, docs := saveFixture(t)
	if err := os.Chmod(objects, 0550); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(objects, 0770) })
	if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err == nil {
		t.Fatal("staged a save without write access")
	}
	if pending, err := hasObjectSave(state); err != nil || pending {
		t.Fatal("unwritable source left an active journal", pending, err)
	}
}

func TestObjectSaveRecoveryChecksReplacedTargets(t *testing.T) {
	for _, kind := range []string{"existing edit", "symlink", "deleted"} {
		t.Run(kind, func(t *testing.T) {
			dir, state, obj, docs := saveFixture(t)
			if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err != nil {
				t.Fatal(err)
			}
			dst := filepath.Join(obj, "Lead.json")
			if err := os.Remove(dst); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "existing edit":
				if err := os.WriteFile(dst, []byte("manual change"), 0600); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Symlink("Note.json", dst); err != nil {
					t.Fatal(err)
				}
			}
			if err := recoverObjectSave(dir, state, newSaveRevision); err == nil {
				t.Fatal("overwrote a changed preimage")
			}
			if ok, err := hasObjectSave(state); err != nil || !ok {
				t.Fatal("journal unavailable", ok, err)
			}
		})
	}
}

func TestObjectSaveRemovesInterruptedTemporary(t *testing.T) {
	dir, state, obj, docs := saveFixture(t)
	if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, docs); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(state)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	j, err := readObjectJournal(root)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(obj, j.Temporary), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = recoverObjectSave(dir, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
	items, err := os.ReadDir(obj)
	if err != nil || len(items) != 2 {
		t.Fatal("temporary left in definition hierarchy", items, err)
	}
}

func TestObjectSaveRejectsSymlinkBeforeParentReference(t *testing.T) {
	dir, state, _, docs := saveFixture(t)
	link := filepath.Join(dir, "jump")
	if err := os.Symlink(t.TempDir(), link); err != nil {
		t.Fatal(err)
	}
	if err := stageObjectSave(link+"/..", state, baseSaveRevision, newSaveRevision, docs); err == nil {
		t.Fatal("normalized away a symlink component of the configured path")
	}
}

func TestObjectSaveAllowsConfiguredRealParentDirectory(t *testing.T) {
	dir, state, _, docs := saveFixture(t)
	configured := filepath.Join(dir, "definition") + "/.."
	if err := stageObjectSave(configured, state, baseSaveRevision, newSaveRevision, docs); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(configured, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
}

func TestResetRemovesOverrideOnlyAfterCommit(t *testing.T) {
	dir, state, obj, _ := saveFixture(t)
	for _, accepted := range []string{baseSaveRevision, newSaveRevision} {
		if err := stageObjectSave(dir, state, baseSaveRevision, newSaveRevision, map[string]json.RawMessage{"Lead": nil}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(obj, "Lead.json")); err != nil {
			t.Fatal("stage removed active override", err)
		}
		if err := recoverObjectSave(dir, state, accepted); err != nil {
			t.Fatal(err)
		}
		_, err := os.Stat(filepath.Join(obj, "Lead.json"))
		if accepted == baseSaveRevision && err != nil || accepted == newSaveRevision && !os.IsNotExist(err) {
			t.Fatal("wrong override after reset", err)
		}
	}
}

func TestRecoverV1JournalFromEarlierBinary(t *testing.T) {
	dir, state, obj, _ := saveFixture(t)
	// Preserve the exact encoding used by version 1, including its checksum.
	payload := fmt.Sprintf(`{"version":1,"directory":%q,"base":%q,"next":%q,"temporary":%q,"objects":{"Note":{"before":"","contents":"e30="}}}`, dir, baseSaveRevision, newSaveRevision, ".mpcrm-save-"+strings.Repeat("c", 64))
	if err := os.WriteFile(filepath.Join(state, "object-save.pending"), []byte(saveHash([]byte(payload))+"\n"+payload), 0600); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(obj, "Note.json")); err != nil || string(got) != "{}" {
		t.Fatal("old pending save was not recovered", err)
	}
}

func TestRecoverSchemaAndACLBatchAfterPartialCommit(t *testing.T) {
	dir, state, obj, docs := saveFixture(t)
	acl := filepath.Join(dir, "acl")
	if err := os.Mkdir(acl, 0700); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(acl, "Lead.json")
	if err := os.WriteFile(old, []byte(`{"ownerField":"createdBy"}`), 0600); err != nil {
		t.Fatal(err)
	}
	changes := sourceChanges{Objects: docs, ACL: map[string]json.RawMessage{"Lead": nil, "Note": json.RawMessage(`{"ownerField":"createdBy"}`)}}
	if err := stageSave(dir, state, baseSaveRevision, newSaveRevision, changes); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatal("staging removed the active ACL", err)
	}
	if err := os.Remove(old); err != nil {
		t.Fatal(err)
	}
	if err := recoverObjectSave(dir, state, newSaveRevision); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(obj, "Note.json")); err != nil || string(got) != string(docs["Note"]) {
		t.Fatal("schema batch did not finish", err)
	}
	if got, err := os.ReadFile(filepath.Join(acl, "Note.json")); err != nil || string(got) != string(changes.ACL["Note"]) {
		t.Fatal("ACL batch did not finish", err)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("ACL reset was not retained", err)
	}
}
