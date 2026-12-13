package storageadapter

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path"
	"strconv"
	"time"

	"mpcrm/internal/core/storage"
)

var remoteMarkers pathLocks

func (d S3) EnsureRecordFolder(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, false)
}
func (d WebDAV) EnsureRecordFolder(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, false)
}
func (d *GoogleDrive) EnsureRecordFolder(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, false)
}

func (d S3) RemoveRecordMarker(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, true)
}
func (d WebDAV) RemoveRecordMarker(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, true)
}
func (d *GoogleDrive) RemoveRecordMarker(ctx context.Context, c storage.Config, folder, recordID string) error {
	return changeRemoteMarker(ctx, d, c, folder, recordID, true)
}

func (d S3) FindMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteMarkedFolder(ctx, d, c, parent, recordID, expected)
}
func (d WebDAV) FindMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteMarkedFolder(ctx, d, c, parent, recordID, expected)
}
func (d *GoogleDrive) FindMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteMarkedFolder(ctx, d, c, parent, recordID, expected)
}

func findRemoteMarkedFolder(ctx context.Context, d rcloneProvider, c storage.Config, parent, recordID, expected string) (string, error) {
	var r remote
	return findMarkedFolder(ctx, d.Validate(c), parent, recordID, expected, func(ctx context.Context, visit func(string) error) error {
		var err error
		r, err = d.remote(ctx, c)
		if err != nil {
			return storage.ErrUnavailable
		}
		return r.listRecordFolders(ctx, parent, visit)
	}, func(ctx context.Context, folder string) (string, error) {
		id, _, err := r.recordMarker(ctx, folder)
		return id, err
	})
}

// Inspect the directory itself before accepting ownership. Missing folders
// and empty prefixes can be used, unmarked non-empty folders cannot.
func (r remote) recordMarker(ctx context.Context, folder string) (id string, occupied bool, err error) {
	var size int64
	found := false
	err = r.listEntries(ctx, folder, false, func(entry remoteEntry) error {
		occupied = true
		if entry.Name != storage.RecordMarkerName {
			return nil
		}
		if found {
			return errMultipleMarkers
		}
		found = true
		if !*entry.IsDir && entry.Size != nil {
			size = *entry.Size
		}
		return nil
	})
	if errors.Is(err, storage.ErrNotFound) {
		return "", false, nil
	}
	if err != nil || !found {
		return "", occupied, err
	}
	if size <= 0 || size > storage.MaxRecordMarkerBytes {
		return "", true, storage.ErrConflict
	}
	var b bytes.Buffer
	cmd := command(ctx, r.options, "cat", "--head", strconv.Itoa(storage.MaxRecordMarkerBytes+1), "--", r.path(folder+"/"+storage.RecordMarkerName))
	cmd.Stdout = &limitedWriter{ctx: ctx, dst: &b, remaining: storage.MaxRecordMarkerBytes + 1}
	if err := cmd.Run(); err != nil {
		return "", true, result(ctx, err)
	}
	owner, err := storage.ParseRecordMarker(b.Bytes())
	if err != nil || int64(b.Len()) != size {
		return "", true, storage.ErrConflict
	}
	return owner, true, nil
}

func changeRemoteMarker(ctx context.Context, d rcloneProvider, c storage.Config, folder, recordID string, remove bool) error {
	if err := checkMarkerArgs(d.Validate(c), folder, recordID); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	r, err := d.remote(ctx, c)
	if err != nil {
		return result(ctx, err)
	}
	// Use the ordinary Drive writer lock to avoid concurrent creation of
	// identically named directories in one shared drive.
	locks, key := &remoteMarkers, d.Destination(c)+"/"+folder
	if r.options["type"] == "drive" {
		locks, key = &driveUploads, r.options["root_folder_id"]
		r.options["use_trash"] = "false"
	}
	release, err := locks.acquire(ctx, key)
	if err != nil {
		return err
	}
	defer release()
	if r.options["type"] == "drive" {
		if err := r.checkDriveRecordFolder(ctx, folder); err != nil {
			return err
		}
	}
	owner, occupied, err := r.recordMarker(ctx, folder)
	if err != nil {
		return err
	}
	if owner != "" && owner != recordID {
		return storage.ErrConflict
	}
	target := r.path(folder + "/" + storage.RecordMarkerName)
	if remove {
		if owner == "" {
			return nil
		}
		return result(ctx, command(ctx, r.options, "deletefile", "--", target).Run())
	}
	if owner == recordID {
		return nil
	}
	if occupied {
		return storage.ErrConflict
	}
	if err := r.writeRecordMarker(ctx, target, recordID); err != nil {
		return err
	}
	if r.options["type"] == "drive" {
		if err := r.checkDriveRecordFolder(ctx, folder); err != nil {
			return err
		}
	}
	owner, _, err = r.recordMarker(ctx, folder)
	if err != nil {
		return err
	}
	if owner == "" {
		return storage.ErrUnavailable
	}
	if owner != recordID {
		return storage.ErrConflict
	}
	return nil
}

func (r remote) checkDriveRecordFolder(ctx context.Context, folder string) error {
	sawFolder := false
	err := r.listEntries(ctx, path.Dir(folder), false, func(entry remoteEntry) error {
		if entry.Name == path.Base(folder) {
			if sawFolder || !*entry.IsDir {
				return storage.ErrConflict
			}
			sawFolder = true
		}
		return nil
	})
	if errors.Is(err, storage.ErrNotFound) {
		return nil
	}
	return err
}

// copyto --ignore-existing cannot intentionally replace an existing marker.
// The caller reads the marker back because a skipped upload also succeeds.
func (r remote) writeRecordMarker(ctx context.Context, target, recordID string) error {
	src, err := os.CreateTemp("", "mpcrm-marker-*")
	if err != nil {
		return storage.ErrLocalStaging
	}
	defer os.Remove(src.Name())
	_, err = src.Write(storage.RecordMarker(recordID))
	if closeErr := src.Close(); err != nil || closeErr != nil {
		return storage.ErrLocalStaging
	}
	return result(ctx, command(ctx, r.options, "copyto", "--ignore-existing", "--", src.Name(), target).Run())
}
