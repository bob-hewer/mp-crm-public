package storageadapter

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLocalVolumeCannotSilentlySwitchStorage(t *testing.T) {
	state := t.TempDir()
	rootPath := t.TempDir()
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	check := localVolumeGuard(state, make([]byte, 32))
	if err = check(root, true); err != nil {
		t.Fatal(err)
	}
	if err = check(root, false); err != nil {
		t.Fatal(err)
	}
	other, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	for _, write := range []bool{false, true} {
		if err = check(other, write); err == nil {
			t.Fatal("unmarked replacement accepted")
		}
	}
	anotherKey := make([]byte, 32)
	anotherKey[0] = 1
	if err = localVolumeGuard(t.TempDir(), anotherKey)(root, true); err == nil {
		t.Fatal("foreign installation overwrote volume marker")
	}
	// The location can move with the complete original volume and its marker.
	if err = os.Rename(filepath.Join(rootPath, localVolumeMarker), filepath.Join(other.Name(), localVolumeMarker)); err != nil {
		t.Fatal(err)
	}
	if err = check(other, false); err != nil {
		t.Fatal("restored volume rejected", err)
	}
}
