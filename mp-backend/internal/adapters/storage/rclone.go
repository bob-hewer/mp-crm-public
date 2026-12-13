package storageadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/storage"
)

// Scope the process environment to this connection. rclone can otherwise inherit
// alternate remotes, hooks, flags, credentials, proxy settings and test modes.
func command(ctx context.Context, remote map[string]string, args ...string) *exec.Cmd {
	args = append([]string{"--config", os.DevNull, "--ask-password=false", "--retries", "1", "--low-level-retries", "1", "--contimeout", "10s", "--timeout", "60s", "--stats", "0"}, args...)
	cmd := exec.CommandContext(ctx, "rclone", args...)
	cmd.Env = []string{"HOME=/nonexistent"}
	for _, k := range []string{"SSL_CERT_FILE", "SSL_CERT_DIR"} {
		if value := os.Getenv(k); value != "" {
			cmd.Env = append(cmd.Env, k+"="+value)
		}
	}
	for name, value := range remote {
		cmd.Env = append(cmd.Env, "RCLONE_CONFIG_STORAGE_"+strings.ToUpper(name)+"="+value)
	}
	cmd.WaitDelay = time.Second
	return cmd
}

type rcloneProvider interface {
	Destination(storage.Config) string
	Validate(storage.Config) error
	remote(context.Context, storage.Config) (remote, error)
}
type remote struct {
	options map[string]string
	root    string
}

func (r remote) path(key string) string {
	name := r.root
	if name != "" && key != "" {
		name += "/"
	}
	return "storage:" + name + key
}

func uploadRemote(ctx context.Context, p rcloneProvider, c storage.Config, key, file string, limit int64) error {
	return upload(ctx, p.Validate(c), key, file, limit, func(ctx context.Context, _, _ string, src *os.File) error {
		r, err := p.remote(ctx, c)
		if err != nil {
			return err
		}
		return r.put(ctx, key, src.Name())
	})
}

func downloadRemote(ctx context.Context, p rcloneProvider, c storage.Config, key, file string, limit int64) (string, error) {
	return download(ctx, p.Validate(c), key, file, limit, func(ctx context.Context, _, _ string, w io.Writer) error {
		r, err := p.remote(ctx, c)
		if err != nil {
			return err
		}
		return r.get(ctx, key, w, limit)
	})
}

func probeRemote(ctx context.Context, p rcloneProvider, c storage.Config) error {
	return probe(ctx, p.Validate(c), func(ctx context.Context) error {
		r, err := p.remote(ctx, c)
		if err != nil {
			return err
		}
		return r.probe(ctx)
	})
}

func (r remote) put(ctx context.Context, key, src string) error {
	absolute, err := filepath.Abs(src)
	if err != nil {
		return err
	}
	// Drive permits duplicate directory names. Two copyto processes could
	// both create the same missing parent, splitting one record across them.
	if r.options["type"] == "drive" {
		release, err := driveUploads.acquire(ctx, r.options["root_folder_id"])
		if err != nil {
			return err
		}
		defer release()
	}
	// The service stages an immutable regular file privately before invoking Put.
	return command(ctx, r.options, "copyto", "--ignore-times", "--", absolute, r.path(key)).Run()
}

type remoteStat struct {
	IsDir *bool
	Size  *int64
}

func (r remote) stat(ctx context.Context, target string) (remoteStat, error) {
	var stat remoteStat
	var info bytes.Buffer
	cmd := command(ctx, r.options, "lsjson", "--stat", "--no-modtime", "--no-mimetype", "--", target)
	cmd.Stdout = &limitedWriter{ctx: ctx, dst: &info, remaining: 16 << 10}
	if err := cmd.Run(); err != nil {
		return stat, err
	}
	if json.Unmarshal(info.Bytes(), &stat) != nil || stat.IsDir == nil || !*stat.IsDir && (stat.Size == nil || *stat.Size < 0) {
		return stat, storage.ErrUnavailable
	}
	return stat, nil
}

func (r remote) get(ctx context.Context, key string, w io.Writer, limit int64) error {
	target := r.path(key)
	// cat also accepts directories and may return an empty stream for a missing
	// key on prefix-based stores. Require file metadata before streaming bytes.
	stat, err := r.stat(ctx, target)
	if err != nil {
		return err
	}
	if *stat.IsDir {
		return storage.ErrUnavailable
	}
	if *stat.Size > limit {
		return storage.ErrTooLarge
	}
	// Bound both the source stream and the destination, even if a provider
	// changes the object or lies about its size between stat and download.
	sink := &limitedWriter{ctx: ctx, dst: w, remaining: *stat.Size}
	cmd := command(ctx, r.options, "cat", "--head", strconv.FormatInt(*stat.Size+1, 10), "--", target)
	cmd.Stdout = sink
	if err := cmd.Run(); err != nil {
		return err
	}
	if sink.remaining != 0 {
		return storage.ErrUnavailable
	}
	return nil
}

func (r remote) probe(ctx context.Context) error {
	// lsjson --stat can report an empty directory for a missing S3 prefix.
	// lsf checks that an authenticated request can actually list this connection.
	return command(ctx, r.options, "lsf", "--max-depth", "1", "--", r.path("")).Run()
}
