package storageadapter

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"mpcrm/internal/core/storage"
)

// Local stores objects beneath a trusted private base. Connection roots are
// always relative to it.
type Local struct {
	LocalRoot string
	// checkLocalRoot verifies the opened volume before accessing any connection.
	// Blob and marker writes may initialize a volume. Get and Probe pass creating=false.
	checkLocalRoot func(root *os.Root, creating bool) error
}

// NewLocal binds local disk access to the installation's private marker and
// key. It performs no filesystem access until initialization or a transfer.
func NewLocal(localRoot, stateDir string, key []byte) *Local {
	return &Local{LocalRoot: localRoot, checkLocalRoot: localVolumeGuard(stateDir, key)}
}

// InitializeLocalVolume pairs a new installation with its initial data volume
// or verifies the existing pair at startup.
func (d Local) InitializeLocalVolume() error {
	root, err := d.directory("", "", true, false)
	if err != nil {
		return err
	}
	return root.Close()
}

// Open each directory as a separate rooted handle. Lstat and SameFile additionally
// exclude in-tree symlinks, which could alias another purpose or connection.
// For read-only probes a missing subdirectory falls back to its existing parent.
func (d Local) directory(subroot, directory string, create, probe bool) (*os.Root, error) {
	if d.LocalRoot == "" || !filepath.IsAbs(d.LocalRoot) {
		return nil, storage.ErrUnavailable
	}
	base := filepath.Clean(d.LocalRoot)
	if create {
		if err := os.MkdirAll(base, 0700); err != nil {
			return nil, err
		}
	}
	info, err := os.Lstat(base)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, storage.ErrUnavailable
	}
	r, err := os.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	if !sameDir(r, info) {
		r.Close()
		return nil, storage.ErrUnavailable
	}
	if d.checkLocalRoot != nil {
		if err := d.checkLocalRoot(r, create); err != nil {
			r.Close()
			return nil, err
		}
	}
	parts := []string{}
	if subroot != "" {
		parts = strings.Split(subroot, "/")
	}
	if directory != "" {
		parts = append(parts, strings.Split(directory, "/")...)
	}
	for _, part := range parts {
		info, err = r.Lstat(part)
		if errors.Is(err, os.ErrNotExist) {
			if probe {
				return r, nil
			}
			if create {
				err = r.Mkdir(part, 0700)
				if err == nil {
					err = syncDir(r)
				}
				if err == nil || errors.Is(err, os.ErrExist) {
					info, err = r.Lstat(part)
				}
			}
		}
		if err != nil {
			r.Close()
			return nil, err
		}
		if !info.IsDir() {
			r.Close()
			return nil, storage.ErrUnavailable
		}
		child, err := r.OpenRoot(part)
		r.Close()
		if err != nil {
			return nil, err
		}
		if !sameDir(child, info) {
			child.Close()
			return nil, storage.ErrUnavailable
		}
		r = child
	}
	return r, nil
}

func sameDir(r *os.Root, info fs.FileInfo) bool {
	current, err := r.Stat(".")
	return err == nil && os.SameFile(info, current)
}

var localRecords pathLocks

// Coordinate directory pruning with writers that may have opened a record
// directory but have not yet created their private temporary file.
func (d Local) lockRecord(ctx context.Context, subroot, directory string) (func(), error) {
	parts := strings.SplitN(directory, "/", 4)
	if len(parts) < 4 {
		return func() {}, nil
	}
	return localRecords.acquire(ctx, filepath.Join(d.LocalRoot, subroot, parts[0], parts[1], parts[2]))
}

func (Local) Type() string { return "local" }
func (d Local) Validate(c storage.Config) error {
	if c.Type == d.Type() && validRoot(c.Root) && len(c.Options) == 0 {
		return nil
	}
	return errConfig
}

func (d Local) Prepare(_ context.Context, c storage.Config) (storage.Config, error) {
	return prepared(c, d.Validate(c))
}

func (d Local) Destination(c storage.Config) string                { return destination(d.Type(), c.Root) }
func (d Local) SameCredentialTarget(old, next storage.Config) bool { return sameTarget(d, old, next) }
func (d Local) Put(ctx context.Context, c storage.Config, key, path string, limit int64) error {
	return upload(ctx, d.Validate(c), key, path, limit, func(ctx context.Context, directory, leaf string, src *os.File) error {
		unlock, err := d.lockRecord(ctx, c.Root, directory)
		if err != nil {
			return err
		}
		defer unlock()
		root, err := d.directory(c.Root, directory, true, false)
		if err != nil {
			return err
		}
		defer root.Close()
		return atomicWrite(ctx, root, leaf, true, limit, func(w io.Writer) error { _, err := io.Copy(w, src); return err })
	})
}

func (d Local) Get(ctx context.Context, c storage.Config, key, path string, limit int64) (string, error) {
	return download(ctx, d.Validate(c), key, path, limit, func(ctx context.Context, directory, leaf string, w io.Writer) error {
		root, err := d.directory(c.Root, directory, false, false)
		if err != nil {
			return err
		}
		defer root.Close()
		f, err := root.OpenFile(leaf, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer f.Close()
		if err := checkSource(f, limit); err != nil {
			return err
		}
		_, err = io.Copy(w, f)
		return err
	})
}

func (d Local) Probe(ctx context.Context, c storage.Config) error {
	return probe(ctx, d.Validate(c), func(ctx context.Context) error {
		root, err := d.directory(c.Root, "", false, true)
		if err != nil {
			return err
		}
		defer root.Close()
		f, err := root.Open(".")
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = f.ReadDir(1)
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	})
}
