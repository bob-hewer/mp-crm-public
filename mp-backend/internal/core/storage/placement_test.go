package storage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mpcrm/internal/core/jobs"
)

const placementFolder = "files/Заказы/Заказ № 1 - 4cb89c21-b82f-4187-a74f-83bca246f69e/Вложения/Файлы/quote - "

// Exercise real staging and verification with a destination which either
// rejects writes or acknowledges damaged data.
type placementDriver struct {
	Driver
	readOnlyRoot string
	corrupt      bool
}

func (d placementDriver) Put(ctx context.Context, c Config, key, src string, size int64) error {
	if c.Root == d.readOnlyRoot {
		return ErrUnavailable
	}
	if err := d.Driver.Put(ctx, c, key, src, size); err != nil {
		return err
	}
	if d.corrupt {
		return os.WriteFile(filepath.Join(c.Root, key), []byte("xyz"), 0600)
	}
	return nil
}

func checkPlacement(t *testing.T, root, key, want string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, key))
	if err != nil || string(data) != want {
		t.Fatalf("%s: got %q, %v, want %q", key, data, err, want)
	}
}

func TestCopyPlacementResumesFromVerifiedDestination(t *testing.T) {
	s, r, driver, _ := fixture(t)
	ctx := t.Context()
	f, err := s.upload(ctx, Files, strings.NewReader("abc"), true, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A later change of assignment must not redirect either copy.
	r.assignment = Assignment{Purpose: Files, PrimaryID: "different"}
	oldKey := Files + "/_staged/" + f.ID
	nextKey := placementFolder + f.ID + ".pdf"
	s.driver = placementDriver{Driver: driver, readOnlyRoot: r.dirs["r"]}
	if err := s.CopyPlacement(ctx, f, nextKey); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("partial placement returned %v", err)
	}
	checkPlacement(t, r.dirs["p"], nextKey, "abc")
	for _, root := range r.dirs {
		checkPlacement(t, root, oldKey, "abc")
		// During the outage only the new primary copy survives.
		if err := os.Remove(filepath.Join(root, oldKey)); err != nil {
			t.Fatal(err)
		}
	}
	s.driver = placementDriver{Driver: driver, readOnlyRoot: r.dirs["p"]}
	for range 2 {
		if err := s.CopyPlacement(ctx, f, nextKey); err != nil {
			t.Fatal(err)
		}
		for _, root := range r.dirs {
			checkPlacement(t, root, nextKey, "abc")
		}
	}
	if r.file != f || r.job != nil {
		t.Fatalf("changed current file or scheduled repair: %+v %+v", r.file, r.job)
	}
}

func TestCopyPlacementUsesVerifiedSource(t *testing.T) {
	s, r, _, _ := fixture(t)
	ctx := t.Context()
	f, err := s.Upload(ctx, Files, strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	oldKey := Files + "/" + f.ID
	nextKey := Files + "/_staged/" + f.ID
	if err := os.WriteFile(filepath.Join(r.dirs["p"], oldKey), []byte("xyz"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.WithUploadLimit(1).CopyPlacement(ctx, f, nextKey); err != nil {
		t.Fatal(err)
	}
	for _, root := range r.dirs {
		checkPlacement(t, root, nextKey, "abc")
	}
	checkPlacement(t, r.dirs["p"], oldKey, "xyz")
	checkPlacement(t, r.dirs["r"], oldKey, "abc")
	if r.file != f || r.job != nil {
		t.Fatalf("changed current file or scheduled repair: %+v %+v", r.file, r.job)
	}
}

func TestCopyPlacementVerifiesAcknowledgedWrites(t *testing.T) {
	s, r, driver, _ := fixture(t)
	ctx := t.Context()
	r.assignment.ReplicaID = ""
	f, err := s.Upload(ctx, Files, strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	nextKey := placementFolder + f.ID + ".pdf"
	s.driver = placementDriver{Driver: driver, corrupt: true}
	if err := s.CopyPlacement(ctx, f, nextKey); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("accepted corrupted copy: %v", err)
	}
	checkPlacement(t, r.dirs["p"], nextKey, "xyz")
	checkPlacement(t, r.dirs["p"], Files+"/"+f.ID, "abc")
	s.driver = driver
	if err := s.CopyPlacement(ctx, f, nextKey); err != nil {
		t.Fatal(err)
	}
	checkPlacement(t, r.dirs["p"], nextKey, "abc")
}

func TestCopyPlacementAbortsWithoutTrustedSource(t *testing.T) {
	s, r, _, _ := fixture(t)
	ctx := t.Context()
	f, err := s.Upload(ctx, Files, strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	nextKey := placementFolder + f.ID + ".pdf"
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := s.CopyPlacement(cancelled, f, nextKey); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled placement returned %v", err)
	}
	for _, root := range r.dirs {
		if err := os.WriteFile(filepath.Join(root, Files, f.ID), []byte("xyz"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.CopyPlacement(ctx, f, nextKey); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("no verified source: %v", err)
	}
	for _, root := range r.dirs {
		if _, err := os.Stat(filepath.Join(root, nextKey)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("copied unverified data: %v", err)
		}
	}
}

func TestCopyPlacementRejectsInvalidKeys(t *testing.T) {
	s, _, _, _ := fixture(t)
	ctx := t.Context()
	f, err := s.Upload(ctx, Files, strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	other := placementFolder + "76a907a5-07fb-4b9d-9e88-9853d57dd87f.pdf"
	for _, key := range []string{"", Files + "/" + f.ID, "files/../" + f.ID, other} {
		if err := s.CopyPlacement(ctx, f, key); !errors.Is(err, ErrInvalid) {
			t.Errorf("key %q returned %v", key, err)
		}
	}
	f.BlobKey = other
	if err := s.CopyPlacement(ctx, f, placementFolder+f.ID+".pdf"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("mismatched source key returned %v", err)
	}
}

type locatedFolder struct {
	Driver
	folder  string
	findErr error
	calls   int
}

func (d *locatedFolder) FindRecordFolder(_ context.Context, _ Config, parent, recordID, expected string) (string, error) {
	d.calls++
	if parent != "files/Заказы" || recordID != "4cb89c21-b82f-4187-a74f-83bca246f69e" || expected != "Заказ № 1 - "+recordID {
		return "", ErrInvalid
	}
	return d.folder, d.findErr
}

func TestRepairFromRenamedRecordDirectory(t *testing.T) {
	s, r, d, _ := fixture(t)
	ctx := t.Context()
	r.assignment.ReplicaID = ""
	f, err := s.Upload(ctx, Files, strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	key := placementFolder + f.ID + ".pdf"
	if err := s.CopyPlacement(ctx, f, key); err != nil {
		t.Fatal(err)
	}
	r.file.BlobKey = key
	parts := strings.Split(key, "/")
	parent := filepath.Join(r.dirs["p"], parts[0], parts[1])
	original := parts[2]
	parts[2] = strings.Replace(original, "Заказ № 1", "Новый", 1)
	if err := os.Rename(filepath.Join(parent, original), filepath.Join(parent, parts[2])); err != nil {
		t.Fatal(err)
	}
	finder := &locatedFolder{Driver: d, folder: parts[2]}
	s.driver = finder
	if _, body, err := s.Download(ctx, Files, f.ID); body != nil || !errors.Is(err, ErrUnavailable) || finder.calls != 0 {
		t.Fatal(err, body, finder.calls)
	}
	repair := func(want bool) {
		t.Helper()
		step, err := s.RepairJob(ctx, jobs.Job{ID: "test"})
		if want {
			if err != nil || !step.Committed || r.job != nil || !r.file.PrimaryReady {
				t.Fatal(step, err)
			}
			return
		}
		if !errors.Is(err, jobs.ErrKeepRetrying) || r.job == nil || r.file.PrimaryReady {
			t.Fatal(step, err)
		}
		if _, err := os.Stat(filepath.Join(r.dirs["p"], key)); !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	finder.findErr = ErrConflict
	repair(false)
	finder.findErr = nil
	finder.folder = "wrong - " + f.ID
	repair(false)
	finder.folder = parts[2]
	renamed := filepath.Join(r.dirs["p"], strings.Join(parts, "/"))
	if err := os.WriteFile(renamed, []byte("xyz"), 0600); err != nil {
		t.Fatal(err)
	}
	repair(false)
	if err := os.WriteFile(renamed, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	repair(true)
	checkPlacement(t, r.dirs["p"], key, "abc")
	checkPlacement(t, r.dirs["p"], strings.Join(parts, "/"), "abc")
}
