package storageadapter

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

const (
	orderFolder    = "files/Заказы"
	orderID        = "43554321-9abc-4def-89ab-cdef12345678"
	canonicalOrder = "Заказ № 1 - " + orderID
	movedOrder     = "Переименованный заказ - " + orderID
)

func checkRecordFolder(t *testing.T, d storage.Adapter, c storage.Config, want string, failure error) {
	t.Helper()
	finder := storage.NewAdapters(d)
	got, err := finder.FindRecordFolder(t.Context(), c, orderFolder, orderID, canonicalOrder)
	if got != want || !errors.Is(err, failure) {
		t.Fatalf("%s lookup: got %q, %v; want %q, %v", d.Type(), got, err, want, failure)
	}
}

func checkDiskFolders(t *testing.T, d storage.Adapter, c storage.Config, base string) {
	t.Helper()
	parent := filepath.Join(base, c.Root, orderFolder)
	add := func(name string) {
		if err := os.MkdirAll(filepath.Join(parent, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	add(canonicalOrder)
	add(filepath.Join("other", movedOrder))
	if err := os.WriteFile(filepath.Join(parent, "file - "+orderID), nil, 0600); err != nil {
		t.Fatal(err)
	}
	checkRecordFolder(t, d, c, "", storage.ErrNotFound)
	add(movedOrder)
	checkRecordFolder(t, d, c, movedOrder, nil)
	add("Копия - " + orderID)
	checkRecordFolder(t, d, c, "", storage.ErrConflict)
}

func TestLocalFindRecordFolder(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type(), Root: "data"}
	checkRecordFolder(t, d, c, "", storage.ErrNotFound)
	if _, err := os.Stat(filepath.Join(d.LocalRoot, c.Root)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("lookup created directories", err)
	}
	parent := filepath.Join(d.LocalRoot, c.Root, orderFolder)
	if err := os.MkdirAll(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(parent, "link - "+orderID)); err != nil {
		t.Fatal(err)
	}
	checkDiskFolders(t, d, c, d.LocalRoot)
}

func TestRecordFolderArgumentsAndLimits(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type()}
	for _, args := range [][3]string{
		{"files", orderID, canonicalOrder},
		{"files/..", orderID, canonicalOrder},
		{"files/one/two", orderID, canonicalOrder},
		{"logs/one", orderID, canonicalOrder},
		{orderFolder, "invalid", "x - invalid"},
		{orderFolder, orderID, "other - 12345678-9abc-4def-89ab-cdef12345678"},
		{orderFolder, orderID, "../" + canonicalOrder},
	} {
		if _, err := d.FindRecordFolder(t.Context(), c, args[0], args[1], args[2]); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("invalid lookup %q returned %v", args, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := d.FindRecordFolder(ctx, c, orderFolder, orderID, canonicalOrder); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	const item = `{"Name":"other","Path":"other","IsDir":true}`
	for _, tc := range []struct {
		list string
		want error
	}{
		{"[" + strings.Repeat(item+",", 9999) + item + "]", nil},
		{"[" + strings.Repeat(item+",", 10000) + item + "]", storage.ErrUnavailable},
		{`[{"Name":"other","Path":"child/other","IsDir":true}]`, storage.ErrUnavailable},
		{"[" + item, storage.ErrUnavailable},
	} {
		search := recordFolderSearch{suffix: " - " + orderID, expected: canonicalOrder}
		if err := readRemoteEntries([]byte(tc.list), true, func(entry remoteEntry) error { return search.consider(entry.Name) }); !errors.Is(err, tc.want) {
			t.Fatalf("lookup response (%d bytes): %v", len(tc.list), err)
		}
	}
}

func TestRecordFolderNameCheckCanFindLateDuplicate(t *testing.T) {
	const other = `{"Name":"other","Path":"other","IsDir":true},`
	const match = `{"Name":"wanted","Path":"wanted","IsDir":true}`
	data := "[" + match + "," + strings.Repeat(other, maxRecordFolderEntries) + match + "]"
	var found int
	err := readRemoteEntries([]byte(data), false, func(entry remoteEntry) error {
		if entry.Name == "wanted" {
			found++
		}
		return nil
	})
	if err != nil || found != 2 {
		t.Fatal(found, err)
	}
}
