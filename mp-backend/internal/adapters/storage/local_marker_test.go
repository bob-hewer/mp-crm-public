package storageadapter

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

const localOrder = orderFolder + "/Заказ № 1"

func TestLocalRecordMarker(t *testing.T) {
	ctx := t.Context()
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type(), Root: "orders"}
	folder := filepath.Join(d.LocalRoot, c.Root, localOrder)
	marker := filepath.Join(folder, storage.RecordMarkerName)
	if err := d.EnsureRecordFolder(ctx, c, localOrder, orderID); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(marker); err != nil || !bytes.Equal(data, storage.RecordMarker(orderID)) {
		t.Fatal("incorrect marker", string(data), err)
	}
	if err := d.Remove(ctx, c, localOrder+"/"+storage.RecordMarkerName); !errors.Is(err, errKey) {
		t.Fatal("ordinary file deletion accepted a marker", err)
	}
	other := identity.New()
	if err := d.RemoveRecordMarker(ctx, c, localOrder, other); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("removed a different record's marker", err)
	}
	file := filepath.Join(folder, "notes.txt")
	if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := d.EnsureRecordFolder(ctx, c, localOrder, orderID); err != nil {
		t.Fatal("repeated reservation", err)
	}
	for range 2 {
		if err := d.RemoveRecordMarker(ctx, c, localOrder, orderID); err != nil {
			t.Fatal("marker removal", err)
		}
	}
	if _, err := os.Lstat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("marker retained", err)
	}
	if err := d.EnsureRecordFolder(ctx, c, localOrder, other); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("claimed a non-empty unmarked directory", err)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "keep" {
		t.Fatal("unrelated file affected", err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := d.EnsureRecordFolder(ctx, c, localOrder, other); err != nil {
		t.Fatal("empty directory rejected", err)
	}
	for range 2 {
		if err := d.RemoveRecordMarker(ctx, c, localOrder, other); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(folder); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("empty record folder retained", err)
	}
	if _, err := os.Stat(filepath.Dir(folder)); err != nil {
		t.Fatal("object folder removed", err)
	}
}

func TestLocalRecordMarkerContention(t *testing.T) {
	ctx := t.Context()
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type()}
	ids := []string{orderID, identity.New()}
	errs := make([]error, 16)
	var wg sync.WaitGroup
	for i := range errs {
		wg.Go(func() { errs[i] = d.EnsureRecordFolder(ctx, c, localOrder, ids[i%2]) })
	}
	wg.Wait()
	entries, err := os.ReadDir(filepath.Join(d.LocalRoot, localOrder))
	if err != nil || len(entries) != 1 || entries[0].Name() != storage.RecordMarkerName {
		t.Fatal("unexpected marker contents", entries, err)
	}
	raw, err := os.ReadFile(filepath.Join(d.LocalRoot, localOrder, storage.RecordMarkerName))
	if err != nil {
		t.Fatal(err)
	}
	owner, err := storage.ParseRecordMarker(raw)
	if err != nil || owner != ids[0] && owner != ids[1] {
		t.Fatal(owner, err)
	}
	for i, err := range errs {
		if ids[i%2] == owner && err != nil || ids[i%2] != owner && !errors.Is(err, storage.ErrConflict) {
			t.Errorf("contender %d for owner %s got %v", i, owner, err)
		}
	}
}

func TestLocalRecordMarkerInvalid(t *testing.T) {
	ctx := t.Context()
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type()}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	for _, op := range []func(context.Context, storage.Config, string, string) error{d.EnsureRecordFolder, d.RemoveRecordMarker} {
		for _, bad := range []string{"files", "files/../order", "backups/Orders/order", localOrder + "/nested"} {
			if err := op(ctx, c, bad, orderID); !errors.Is(err, storage.ErrInvalid) {
				t.Fatal(bad, err)
			}
		}
		if err := op(ctx, c, localOrder, "invalid"); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(err)
		}
		if err := op(cancelled, c, localOrder, orderID); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	}
	parent := filepath.Join(d.LocalRoot, orderFolder)
	if err := os.MkdirAll(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "occupied"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(parent, "alias")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"occupied", "alias"} {
		if err := d.EnsureRecordFolder(ctx, c, orderFolder+"/"+name, orderID); !errors.Is(err, storage.ErrConflict) {
			t.Fatal("claimed a non-directory", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, storage.RecordMarkerName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created marker in linked directory", err)
	}
	for _, kind := range []string{"broken", "oversize", "directory", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			folder := localOrder + kind
			path := filepath.Join(d.LocalRoot, folder)
			if err := os.MkdirAll(path, 0700); err != nil {
				t.Fatal(err)
			}
			marker := filepath.Join(path, storage.RecordMarkerName)
			var err error
			switch kind {
			case "broken":
				err = os.WriteFile(marker, []byte("{"), 0600)
			case "oversize":
				err = os.WriteFile(marker, append(storage.RecordMarker(orderID), strings.Repeat(" ", storage.MaxRecordMarkerBytes)...), 0600)
			case "directory":
				err = os.Mkdir(marker, 0700)
			case "symlink":
				if err = os.WriteFile(filepath.Join(path, "real"), storage.RecordMarker(orderID), 0600); err == nil {
					err = os.Symlink("real", marker)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, op := range []func(context.Context, storage.Config, string, string) error{d.EnsureRecordFolder, d.RemoveRecordMarker} {
				if err := op(ctx, c, folder, orderID); !errors.Is(err, storage.ErrConflict) {
					t.Fatal("invalid marker accepted", err)
				}
			}
			if _, err := os.Lstat(marker); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestLocalFindMarkedFolder(t *testing.T) {
	ctx := t.Context()
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type(), Root: "store"}
	find := func(want string, failure error) {
		t.Helper()
		got, err := d.FindMarkedFolder(ctx, c, orderFolder, orderID, "Заказ № 1")
		if got != want || !errors.Is(err, failure) {
			t.Fatalf("found %q with %v, want %q with %v", got, err, want, failure)
		}
	}
	find("", storage.ErrNotFound)
	if _, err := os.Stat(filepath.Join(d.LocalRoot, c.Root)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("lookup created directories", err)
	}
	if err := d.EnsureRecordFolder(ctx, c, localOrder, orderID); err != nil {
		t.Fatal(err)
	}
	find("", storage.ErrNotFound)
	const renamed = "Исправленный заказ"
	parent := filepath.Join(d.LocalRoot, c.Root, orderFolder)
	if err := os.Rename(filepath.Join(d.LocalRoot, c.Root, localOrder), filepath.Join(parent, renamed)); err != nil {
		t.Fatal(err)
	}
	if err := d.EnsureRecordFolder(ctx, c, localOrder, orderID); err != nil {
		t.Fatal(err)
	}
	if err := d.EnsureRecordFolder(ctx, c, orderFolder+"/Другой", identity.New()); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(renamed, filepath.Join(parent, "alias")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(parent, "unrelated", "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "unrelated", "nested", storage.RecordMarkerName), storage.RecordMarker(orderID), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "unrelated", storage.RecordMarkerName), []byte("malformed"), 0600); err != nil {
		t.Fatal(err)
	}
	find(renamed, nil)
	if err := d.EnsureRecordFolder(ctx, c, orderFolder+"/Копия", orderID); err != nil {
		t.Fatal(err)
	}
	find("", storage.ErrConflict)
}
