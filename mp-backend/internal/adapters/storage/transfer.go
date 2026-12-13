package storageadapter

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"mpcrm/internal/core/storage"
)

// Only operations that may mutate the same directory tree wait for one
// another. Drop idle keys immediately, including for deleted records.
type pathLocks struct {
	active sync.Map
}

func (l *pathLocks) acquire(ctx context.Context, key string) (func(), error) {
	done := make(chan struct{})
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		owner, busy := l.active.LoadOrStore(key, done)
		if !busy {
			return func() {
				l.active.Delete(key)
				close(done)
			}, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-owner.(chan struct{}):
		}
	}
}

func result(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, storage.ErrTooLarge) {
		return storage.ErrTooLarge
	}
	if errors.Is(err, storage.ErrLocalStaging) {
		return storage.ErrLocalStaging
	}
	return storage.ErrUnavailable
}

func upload(ctx context.Context, valid error, key, sourcePath string, limit int64, write func(context.Context, string, string, *os.File) error) error {
	if valid != nil {
		return valid
	}
	directory, leaf, ok := storage.SplitBlobKey(key)
	if !ok {
		return errKey
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	src, err := os.OpenFile(sourcePath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return result(ctx, err)
	}
	defer src.Close()
	if err := checkSource(src, limit); err != nil {
		return result(ctx, err)
	}
	return result(ctx, write(ctx, directory, leaf, src))
}

func download(ctx context.Context, valid error, key, destinationPath string, limit int64, read func(context.Context, string, string, io.Writer) error) (string, error) {
	if valid != nil {
		return "", valid
	}
	directory, leaf, ok := storage.SplitBlobKey(key)
	if !ok {
		return "", errKey
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	// The service owns this private staging directory. Never expose a partial read
	// at its destination, even when a subprocess exits after writing some bytes.
	dest, err := os.OpenRoot(filepath.Dir(destinationPath))
	if err != nil {
		return "", result(ctx, storage.ErrLocalStaging)
	}
	defer dest.Close()
	hash := sha256.New()
	var readErr error
	err = atomicWrite(ctx, dest, filepath.Base(destinationPath), false, limit, func(w io.Writer) error {
		sink := &stagingWriter{dst: io.MultiWriter(w, hash)}
		readErr = read(ctx, directory, leaf, sink)
		if sink.failed {
			// A provider subprocess may report only that streaming failed.
			// The writer still knows whether the private destination caused it.
			readErr = storage.ErrLocalStaging
		}
		return readErr
	})
	if err != nil && readErr == nil {
		// The source completed (or never opened). Creating, closing or
		// publishing the temporary file failed locally.
		err = storage.ErrLocalStaging
	}
	if err != nil {
		return "", result(ctx, err)
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

type stagingWriter struct {
	dst    io.Writer
	failed bool
}

func (w *stagingWriter) Write(p []byte) (int, error) {
	n, err := w.dst.Write(p)
	// The wrapped writer enforces the size limit and observes cancellation.
	// Neither signal is a failure of the local destination.
	if err != nil && !errors.Is(err, storage.ErrTooLarge) &&
		!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
		w.failed = true
	}
	return n, err
}

func probe(ctx context.Context, valid error, check func(context.Context) error) error {
	if valid != nil {
		return valid
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	return result(ctx, check(ctx))
}

func checkSource(f *os.File, limit int64) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return storage.ErrUnavailable
	}
	if info.Size() > limit {
		return storage.ErrTooLarge
	}
	return nil
}

func syncDir(r *os.Root) error {
	f, err := r.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

type limitedWriter struct {
	ctx       context.Context
	dst       io.Writer
	remaining int64
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(p)) > w.remaining {
		return 0, storage.ErrTooLarge
	}
	n, err := w.dst.Write(p)
	w.remaining -= int64(n)
	return n, err
}

func atomicWrite(ctx context.Context, r *os.Root, leaf string, durable bool, limit int64, write func(io.Writer) error) error {
	name := ".pending-" + rand.Text()
	f, err := r.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(name)
	err = write(&limitedWriter{ctx: ctx, dst: f, remaining: limit})
	if err == nil && durable {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := r.Rename(name, leaf); err != nil {
		return err
	}
	if durable {
		return syncDir(r)
	}
	return nil
}
