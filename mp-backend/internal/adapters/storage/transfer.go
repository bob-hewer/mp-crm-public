package storageadapter

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"mpcrm/internal/core/storage"
)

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
	return storage.ErrUnavailable
}

func upload(ctx context.Context, valid error, key, sourcePath string, write func(context.Context, string, string, *os.File) error) error {
	if valid != nil {
		return valid
	}
	purpose, id, err := splitKey(key)
	if err != nil {
		return err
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
	if err := checkSource(src); err != nil {
		return result(ctx, err)
	}
	return result(ctx, write(ctx, purpose, id, src))
}

func download(ctx context.Context, valid error, key, destinationPath string, read func(context.Context, string, string, io.Writer) error) error {
	if valid != nil {
		return valid
	}
	purpose, id, err := splitKey(key)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	// The service owns this private staging directory. Never expose a partial read
	// at its destination, even when a subprocess exits after writing some bytes.
	dest, err := os.OpenRoot(filepath.Dir(destinationPath))
	if err != nil {
		return result(ctx, err)
	}
	defer dest.Close()
	err = atomicWrite(ctx, dest, filepath.Base(destinationPath), false, func(w io.Writer) error {
		return read(ctx, purpose, id, w)
	})
	return result(ctx, err)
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

func checkSource(f *os.File) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return storage.ErrUnavailable
	}
	if info.Size() > storage.MaxFileSize {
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

func atomicWrite(ctx context.Context, r *os.Root, id string, durable bool, write func(io.Writer) error) error {
	name := ".pending-" + rand.Text()
	f, err := r.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(name)
	err = write(&limitedWriter{ctx: ctx, dst: f, remaining: storage.MaxFileSize})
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
	if err := r.Rename(name, id); err != nil {
		return err
	}
	if durable {
		return syncDir(r)
	}
	return nil
}
