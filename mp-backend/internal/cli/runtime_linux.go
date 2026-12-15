package cli

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// ResolveSocket validates an existing instance directory without creating it.
// Read-only commands such as status must never initialize an instance.
func ResolveSocket(override string) (string, error) {
	if override != "" && !filepath.IsAbs(override) {
		return "", errors.New("--runtime-dir must be absolute")
	}
	dir := override
	if dir == "" {
		if base := os.Getenv("XDG_RUNTIME_DIR"); base != "" {
			if !filepath.IsAbs(base) {
				return "", errors.New("XDG_RUNTIME_DIR must be absolute")
			}
			dir = filepath.Join(base, "mpcrm")
		} else {
			dir = filepath.Join(os.TempDir(), fmt.Sprintf("mpcrm-%d", os.Getuid()))
		}
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if err = checkDirectory(dir); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	return filepath.Join(dir, "control.sock"), nil
}

func checkDirectory(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode() != os.ModeDir|0700 || !owned(info) {
		return fmt.Errorf("%s must be a private directory owned by the current user with mode 0700", dir)
	}
	return nil
}

func owned(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Getuid())
}

func ensureDirectory(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	return checkDirectory(dir)
}

// Check the opened descriptor: a path check alone cannot identify the file
// that receives a subsequent flock or a child's logs.
func openPrivateFile(path string, flags int) (*os.File, error) {
	file, err := os.OpenFile(path, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err == nil && (!info.Mode().IsRegular() || info.Mode() != 0600 || !owned(info)) {
		err = fmt.Errorf("%s must be a regular file owned by the current user with mode 0600", path)
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

// InstanceActive distinguishes an offline application from a process that
// owns the directory but cannot currently serve status (startup or drain).
// A shared flock tests the daemon's exclusive lock without creating a file.
func InstanceActive(socket string) (bool, error) {
	dir := filepath.Dir(socket)
	if err := checkDirectory(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	info, err := os.Lstat(socket)
	switch {
	case err == nil:
		if info.Mode() != os.ModeSocket|0600 || !owned(info) {
			return false, fmt.Errorf("unsafe control socket: %s", socket)
		}
	case !errors.Is(err, os.ErrNotExist):
		return false, err
	}
	lock, err := openPrivateFile(filepath.Join(dir, "daemon.lock"), os.O_RDONLY)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer lock.Close()
	err = syscall.Flock(int(lock.Fd()), syscall.LOCK_SH|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return true, nil
	}
	return false, err
}

func ListenPrivate(socket string) (*os.File, net.Listener, error) {
	dir := filepath.Dir(socket)
	if err := ensureDirectory(dir); err != nil {
		return nil, nil, err
	}
	lock, err := openPrivateFile(filepath.Join(dir, "daemon.lock"), os.O_CREATE|os.O_RDWR)
	if err != nil {
		return nil, nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, nil, ErrAlreadyRunning
		}
		return nil, nil, fmt.Errorf("lock instance: %w", err)
	}
	listener, err := listenLocked(socket)
	if err != nil {
		lock.Close()
		return nil, nil, err
	}
	return lock, listener, nil
}

func listenLocked(path string) (net.Listener, error) {
	info, err := os.Lstat(path)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSocket == 0 || !owned(info) {
			return nil, fmt.Errorf("refusing to replace %s: expected an owned Unix socket", path)
		}
		peer, probeErr := net.DialTimeout("unix", path, 2*time.Second)
		if probeErr == nil {
			peer.Close()
			return nil, ErrAlreadyRunning
		}
		// Only a refused connection confirms that the inode has no listener.
		if !errors.Is(probeErr, syscall.ECONNREFUSED) {
			return nil, fmt.Errorf("check existing socket: %w", probeErr)
		}
		if err = os.Remove(path); err != nil {
			return nil, err
		}
	case !errors.Is(err, os.ErrNotExist):
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}
