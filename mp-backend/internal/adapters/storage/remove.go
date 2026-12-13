package storageadapter

import (
	"context"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"mpcrm/internal/core/storage"
)

// Cleanup may remove only the validated leaf of a generated files key.
func remove(ctx context.Context, valid error, key string, fn func(context.Context, string, string) error) error {
	directory, leaf, ok := storage.SplitBlobKey(key)
	if !ok || !strings.HasPrefix(key, storage.Files+"/") {
		return errKey
	}
	if valid != nil {
		return valid
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	return result(ctx, fn(ctx, directory, leaf))
}

func (d Local) Remove(ctx context.Context, c storage.Config, key string) error {
	return remove(ctx, d.Validate(c), key, func(ctx context.Context, directory, leaf string) error {
		unlock, err := d.lockRecord(ctx, c.Root, directory)
		if err != nil {
			return err
		}
		defer unlock()
		root, err := d.directory(c.Root, directory, false, false)
		if errors.Is(err, os.ErrNotExist) {
			// A missing connection subdirectory is harmless only when the
			// installation still sees its own guarded volume.
			return d.Probe(ctx, c)
		}
		if err != nil {
			return err
		}
		defer root.Close()
		info, err := root.Lstat(leaf)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil || !info.Mode().IsRegular() {
			return storage.ErrUnavailable
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := unlinkAndSync(root, leaf, 0); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		d.pruneRecordDirs(ctx, c.Root, directory)
		return nil
	})
}

// Never walk the contents of a directory. AT_REMOVEDIR refuses files,
// symlinks and non-empty directories atomically. Cleanup stops at the record
// folder and cannot turn a successful file removal into a failed transfer.
func (d Local) pruneRecordDirs(ctx context.Context, subroot, directory string) {
	parts := strings.Split(directory, "/")
	for i := len(parts) - 1; i >= 2 && ctx.Err() == nil; i-- {
		parent, err := d.directory(subroot, strings.Join(parts[:i], "/"), false, false)
		if err != nil {
			return
		}
		err = unlinkAndSync(parent, parts[i], unix.AT_REMOVEDIR)
		parent.Close()
		if err != nil {
			return
		}
	}
}

func unlinkAndSync(parent *os.Root, leaf string, flags int) error {
	dir, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := unix.Unlinkat(int(dir.Fd()), leaf, flags); err != nil {
		return err
	}
	return dir.Sync()
}

func (p S3) Remove(ctx context.Context, c storage.Config, key string) error {
	return removeRemote(ctx, p, c, key)
}
func (p WebDAV) Remove(ctx context.Context, c storage.Config, key string) error {
	return removeRemote(ctx, p, c, key)
}
func (p *GoogleDrive) Remove(ctx context.Context, c storage.Config, key string) error {
	return removeRemote(ctx, p, c, key)
}

func removeRemote(ctx context.Context, p rcloneProvider, c storage.Config, key string) error {
	return remove(ctx, p.Validate(c), key, func(ctx context.Context, _, _ string) error {
		r, err := p.remote(ctx, c)
		if err != nil {
			return err
		}
		if r.options["type"] == "drive" {
			r.options["use_trash"] = "false"
		}
		target := r.path(key)
		// deletefile alone reports a generic failure on missing files. Stat
		// distinguishes absence from permission and connectivity failures.
		stat, err := r.stat(ctx, target)
		var exit *exec.ExitError
		if errors.As(err, &exit) && (exit.ExitCode() == 3 || exit.ExitCode() == 4) {
			return nil
		}
		if err != nil {
			return err
		}
		if *stat.IsDir {
			// S3 reports an absent object as an empty virtual prefix.
			if r.options["type"] == "s3" {
				return nil
			}
			return storage.ErrUnavailable
		}
		return command(ctx, r.options, "deletefile", "--", target).Run()
	})
}

func (p YandexDisk) Remove(ctx context.Context, c storage.Config, key string) error {
	return (diskClient{}).remove(ctx, c, key)
}

func (d diskClient) remove(ctx context.Context, c storage.Config, key string) error {
	return remove(ctx, (YandexDisk{}).Validate(c), key, func(ctx context.Context, _, _ string) error {
		target := "disk:/" + path.Join(c.Root, key)
		status, info, err := d.info(ctx, c, target, "type,md5")
		if err != nil {
			return err
		}
		if status == http.StatusNotFound {
			return nil
		}
		// Disk's DELETE also removes folders. Pin the observed file so a
		// concurrent replacement cannot turn the request into a tree removal.
		digest, _ := info["md5"].(string)
		sum, err := hex.DecodeString(digest)
		if status != http.StatusOK || info["type"] != "file" || err != nil || len(sum) != 16 {
			return storage.ErrUnavailable
		}
		status, _, err = d.api(ctx, c, http.MethodDelete, "/resources", url.Values{"path": {target}, "permanently": {"true"}, "md5": {digest}})
		if err != nil {
			return err
		}
		switch status {
		case http.StatusNoContent, http.StatusNotFound:
			return nil
		case http.StatusAccepted:
			// Never follow a supplied operation link. Keep the durable cleanup
			// pending until a subsequent metadata read confirms absence.
			status, _, err = d.info(ctx, c, target, "type")
			if err == nil && status == http.StatusNotFound {
				return nil
			}
		}
		return storage.ErrUnavailable
	})
}
