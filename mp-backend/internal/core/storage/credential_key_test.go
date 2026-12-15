package storage

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestStorageKeyPersistsAndRejectsUnsafeReplacement(t *testing.T) {
	d := t.TempDir()
	a, err := CredentialKey(d)
	if err != nil || len(a) != 32 {
		t.Fatal(err)
	}
	b, err := CredentialKey(d)
	if err != nil || !bytes.Equal(a, b) {
		t.Fatal("key changed", err)
	}
	name := filepath.Join(d, "key")
	if err = os.Chmod(name, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err = CredentialKey(d); err == nil {
		t.Fatal("publicly readable key accepted")
	}
}
