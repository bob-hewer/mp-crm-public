package storageadapter

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"mpcrm/internal/core/storage"
)

const (
	markerFolder = orderFolder + "/Заказ № 1"
	markerKey    = markerFolder + "/" + storage.RecordMarkerName
	otherOrderID = "23456789-9abc-4def-89ab-cdef12345678"
)

func checkRemoteMarker(t *testing.T, provider storage.Adapter, c storage.Config) {
	t.Helper()
	d := storage.NewAdapters(provider)
	ctx := t.Context()
	for range 2 {
		if err := d.EnsureRecordFolder(ctx, c, markerFolder, orderID); err != nil {
			t.Fatalf("%s ensure: %v", provider.Type(), err)
		}
	}
	if err := d.EnsureRecordFolder(ctx, c, markerFolder, otherOrderID); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("reassigned marker: %v", err)
	}
	if err := d.RemoveRecordMarker(ctx, c, markerFolder, otherOrderID); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("removed foreign marker: %v", err)
	}
	if got, err := d.FindMarkedFolder(ctx, c, orderFolder, orderID, "Прежнее название"); err != nil || got != "Заказ № 1" {
		t.Fatalf("unrecognized renamed folder %q: %v", got, err)
	}
	for range 2 {
		if err := d.RemoveRecordMarker(ctx, c, markerFolder, orderID); err != nil {
			t.Fatal(err)
		}
	}
}

func checkWebDAVMarkers(t *testing.T, d WebDAV, c storage.Config, root string) {
	t.Helper()
	checkRemoteMarker(t, d, c)
	dir := filepath.Join(root, c.Root, markerFolder)
	ctx := t.Context()
	api := storage.NewAdapters(d)
	if err := os.WriteFile(filepath.Join(dir, "other"), []byte("untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := api.EnsureRecordFolder(ctx, c, markerFolder, orderID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("adopted occupied folder", err)
	}
	marker := filepath.Join(dir, storage.RecordMarkerName)
	if err := os.WriteFile(marker, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := api.EnsureRecordFolder(ctx, c, markerFolder, orderID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("replaced malformed marker", err)
	}
	if err := api.RemoveRecordMarker(ctx, c, markerFolder, orderID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("removed malformed marker", err)
	}
	if got := readData(t, marker); got != "broken" {
		t.Fatal(got)
	}
	if err := os.WriteFile(marker, storage.RecordMarker(orderID), 0600); err != nil {
		t.Fatal(err)
	}
	if err := api.RemoveRecordMarker(ctx, c, markerFolder, orderID); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Первый", "Другой"} {
		if err := api.EnsureRecordFolder(ctx, c, orderFolder+"/"+name, orderID); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := api.FindMarkedFolder(ctx, c, orderFolder, orderID, "Первый"); got != "Другой" || err != nil {
		t.Fatal("expected folder was not excluded", got, err)
	}
	if got, err := api.FindMarkedFolder(ctx, c, orderFolder, orderID, "Утерян"); got != "" || !errors.Is(err, storage.ErrConflict) {
		t.Fatal("duplicate ownership", got, err)
	}
	if got := readData(t, filepath.Join(dir, "other")); got != "untouched" {
		t.Fatal(got)
	}
}

func TestFindMarkedFolderValidatesBeforeListing(t *testing.T) {
	list := func(context.Context, func(string) error) error {
		t.Fatal("listed with invalid arguments")
		return nil
	}
	for _, args := range [][3]string{
		{"files", orderID, "Заказы/Заказ № 1"},
		{"files/..", orderID, "Заказ № 1"},
		{"files/Заказы/Чужое", orderID, "Заказ № 1"},
		{orderFolder, "incorrect", "Заказ № 1"},
		{orderFolder, orderID, ""},
	} {
		if _, err := findMarkedFolder(t.Context(), nil, args[0], args[1], args[2], list, nil); !errors.Is(err, storage.ErrInvalid) {
			t.Fatalf("%v: %v", args, err)
		}
	}
}

func TestFindMarkedFolderRequiresCompleteUniqueListing(t *testing.T) {
	for _, tc := range []struct {
		name      string
		count     int
		duplicate bool
		want      error
	}{
		{"too many", 10001, false, storage.ErrUnavailable},
		{"duplicate", 2, true, storage.ErrConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			list := func(ctx context.Context, visit func(string) error) error {
				for i := range tc.count {
					name := strconv.Itoa(i)
					if tc.duplicate {
						name = "Первая"
					}
					if err := visit(name); err != nil {
						return err
					}
				}
				return nil
			}
			read := func(context.Context, string) (string, error) {
				t.Fatal("read from incomplete or ambiguous list")
				return "", nil
			}
			if got, err := findMarkedFolder(t.Context(), nil, orderFolder, orderID, "Первая", list, read); got != "" || !errors.Is(err, tc.want) {
				t.Fatal(got, err)
			}
		})
	}
}
