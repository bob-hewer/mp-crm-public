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
	"time"

	"mpcrm/internal/core/storage"
)

// A removal can address only one generated file UUID. No caller-supplied
// paths or directory operations cross this boundary.
func remove(ctx context.Context, valid error, key string, fn func(context.Context, string) error) error {
	purpose, id, err := splitKey(key)
	if err != nil || purpose != storage.Files {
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
	return result(ctx, fn(ctx, id))
}

func (d Local) Remove(ctx context.Context, c storage.Config, key string) error {
	return remove(ctx, d.Validate(c), key, func(ctx context.Context, id string) error {
		root, err := d.directory(c.Root, storage.Files, false, false)
		if errors.Is(err, os.ErrNotExist) {
			// A missing connection subdirectory is harmless only when the
			// installation still sees its own guarded volume.
			return d.Probe(ctx, c)
		}
		if err != nil {
			return err
		}
		defer root.Close()
		info, err := root.Lstat(id)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil || !info.Mode().IsRegular() {
			return storage.ErrUnavailable
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := root.Remove(id); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return syncDir(root)
	})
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
	return remove(ctx, p.Validate(c), key, func(ctx context.Context, _ string) error {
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
	return remove(ctx, (YandexDisk{}).Validate(c), key, func(ctx context.Context, _ string) error {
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
