package storageadapter

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path"
	"syscall"
	"time"

	"mpcrm/internal/core/storage"
)

// A marker is a private directory entry. Never pass its name to the blob
// transfer functions or follow a link when looking up a folder's owner.
func readLocalMarker(root *os.Root) (string, error) {
	info, err := root.Lstat(storage.RecordMarkerName)
	if errors.Is(err, os.ErrNotExist) {
		return "", storage.ErrNotFound
	}
	if err != nil {
		return "", storage.ErrUnavailable
	}
	if !info.Mode().IsRegular() || info.Size() > storage.MaxRecordMarkerBytes {
		return "", storage.ErrConflict
	}
	f, err := root.OpenFile(storage.RecordMarkerName, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", storage.ErrUnavailable
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(info, current) {
		return "", storage.ErrUnavailable
	}
	data, err := io.ReadAll(io.LimitReader(f, storage.MaxRecordMarkerBytes+1))
	if err != nil {
		return "", storage.ErrUnavailable
	}
	id, err := storage.ParseRecordMarker(data)
	if err != nil {
		return "", storage.ErrConflict
	}
	return id, nil
}

func publishLocalMarker(ctx context.Context, root *os.Root, id string) error {
	dir, err := root.Open(".")
	if err != nil {
		return storage.ErrUnavailable
	}
	entries, err := dir.ReadDir(1)
	dir.Close()
	if len(entries) != 0 {
		return storage.ErrConflict
	}
	if !errors.Is(err, io.EOF) {
		return storage.ErrUnavailable
	}

	// Link publishes the complete, synced marker only if the name is free.
	// A competing creator may already have won. The caller checks the owner.
	tmp := ".marker-" + rand.Text()
	if err := atomicWrite(ctx, root, tmp, true, storage.MaxRecordMarkerBytes, func(w io.Writer) error {
		_, err := w.Write(storage.RecordMarker(id))
		return err
	}); err != nil {
		return result(ctx, err)
	}
	err = root.Link(tmp, storage.RecordMarkerName)
	if cleanup := unlinkAndSync(root, tmp, 0); cleanup != nil {
		return storage.ErrUnavailable
	}
	if err != nil && !errors.Is(err, os.ErrExist) {
		return storage.ErrUnavailable
	}
	return nil
}

func (d Local) EnsureRecordFolder(ctx context.Context, c storage.Config, folder, recordID string) error {
	return d.updateRecordMarker(ctx, c, folder, recordID, false)
}

func (d Local) RemoveRecordMarker(ctx context.Context, c storage.Config, folder, recordID string) error {
	return d.updateRecordMarker(ctx, c, folder, recordID, true)
}

func (d Local) updateRecordMarker(ctx context.Context, c storage.Config, folder, recordID string, remove bool) error {
	if err := checkMarkerArgs(d.Validate(c), folder, recordID); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	unlock, err := d.lockRecord(ctx, c.Root, folder+"/"+storage.RecordMarkerName)
	if err != nil {
		return err
	}
	defer unlock()
	root, err := d.directory(c.Root, folder, !remove, false)
	if remove && errors.Is(err, os.ErrNotExist) {
		return d.Probe(ctx, c)
	}
	if err != nil {
		// A pre-existing file at the requested name also occupies the slot.
		if parent, e := d.directory(c.Root, path.Dir(folder), false, false); e == nil {
			defer parent.Close()
			if info, e := parent.Lstat(path.Base(folder)); e == nil && !info.IsDir() {
				return storage.ErrConflict
			}
		}
		return result(ctx, err)
	}
	defer root.Close()
	owner, err := readLocalMarker(root)
	if errors.Is(err, storage.ErrNotFound) {
		if remove {
			return nil
		}
		if err := publishLocalMarker(ctx, root, recordID); err != nil {
			return err
		}
		owner, err = readLocalMarker(root)
		if errors.Is(err, storage.ErrNotFound) {
			return storage.ErrUnavailable
		}
	}
	if err != nil {
		return err
	}
	if owner != recordID {
		return storage.ErrConflict
	}
	if !remove {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unlinkAndSync(root, storage.RecordMarkerName, 0); err != nil && !errors.Is(err, os.ErrNotExist) {
		return storage.ErrUnavailable
	}
	d.pruneRecordDirs(ctx, c.Root, folder)
	return nil
}

func (d Local) FindMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findMarkedFolder(ctx, d.Validate(c), parent, recordID, expected, func(ctx context.Context, visit func(string) error) error {
		return d.listRecordFolders(ctx, c, parent, visit)
	}, func(ctx context.Context, folder string) (string, error) {
		root, err := d.directory(c.Root, folder, false, false)
		if errors.Is(err, os.ErrNotExist) {
			return "", storage.ErrNotFound
		}
		if err != nil {
			return "", storage.ErrUnavailable
		}
		defer root.Close()
		return readLocalMarker(root)
	})
}
