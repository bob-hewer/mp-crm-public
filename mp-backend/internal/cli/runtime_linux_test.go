//go:build linux

package cli

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func privateDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestSingletonPreservesOtherListenersAndFiles(t *testing.T) {
	dir := privateDir(t)
	socket := filepath.Join(dir, "control.sock")
	lock, listener, err := ListenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, _, err := ListenPrivate(socket); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("duplicate listener: %v", err)
	}
	peer, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	peer.Close()
	listener.Close()
	lock.Close()
	if _, err := os.Stat(filepath.Join(dir, "daemon.lock")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(socket, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ListenPrivate(socket); err == nil {
		t.Fatal("regular file replaced")
	}
	content, err := os.ReadFile(socket)
	if err != nil || string(content) != "preserve" {
		t.Fatal(content, err)
	}
}

func TestRuntimeRejectsUnsafeExistingPaths(t *testing.T) {
	if _, err := ResolveSocket("relative"); err == nil {
		t.Fatal("relative override accepted")
	}
	dir := privateDir(t)
	other := filepath.Join(dir, "other")
	if err := os.Mkdir(other, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(other, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveSocket(link); err == nil {
		t.Fatal("symlink accepted")
	}
	if err := os.Chmod(other, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveSocket(other); err == nil {
		t.Fatal("public directory accepted")
	}
	t.Setenv("XDG_RUNTIME_DIR", "relative")
	if _, err := ResolveSocket(""); err == nil {
		t.Fatal("relative XDG_RUNTIME_DIR accepted")
	}
}

func TestOnlyAnUnboundSocketIsReplaced(t *testing.T) {
	dir := privateDir(t)
	socket := filepath.Join(dir, "control.sock")
	original, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	original.SetUnlinkOnClose(false)
	if _, _, err := ListenPrivate(socket); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("unlocked live listener: %v", err)
	}
	if err := original.Close(); err != nil {
		t.Fatal(err)
	}
	lock, listener, err := ListenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	defer listener.Close()
	for _, path := range []string{socket, filepath.Join(dir, "daemon.lock")} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0600 {
			t.Errorf("%s mode = %v", path, info.Mode())
		}
	}
}

func TestPrivateLogRefusesUnsafeFiles(t *testing.T) {
	dir := privateDir(t)
	target := filepath.Join(dir, "target")
	logPath := filepath.Join(dir, "app.log")
	if err := os.WriteFile(target, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, logPath); err != nil {
		t.Fatal(err)
	}
	if _, err := openPrivateFile(logPath, os.O_WRONLY|os.O_APPEND); err == nil {
		t.Fatal("opened symlink log")
	}
	if err := os.Chmod(target, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := openPrivateFile(target, os.O_WRONLY|os.O_APPEND); err == nil {
		t.Fatal("opened public log")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "existing" {
		t.Fatal("original content changed", err)
	}
}

func TestInstanceActiveReadsTheExistingLock(t *testing.T) {
	dir := privateDir(t)
	socket := filepath.Join(dir, "control.sock")
	if active, err := InstanceActive(socket); err != nil || active {
		t.Fatalf("new directory: active=%v error=%v", active, err)
	}
	path := filepath.Join(dir, "daemon.lock")
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("probe created a lock: %v", err)
	}
	lock, listener, err := ListenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	defer listener.Close()
	if active, err := InstanceActive(socket); err != nil || !active {
		t.Fatalf("running: active=%v error=%v", active, err)
	}
	listener.Close()
	if active, err := InstanceActive(socket); err != nil || !active {
		t.Fatalf("draining without socket: active=%v error=%v", active, err)
	}
	lock.Close()
	if active, err := InstanceActive(socket); err != nil || active {
		t.Fatalf("stopped: active=%v error=%v", active, err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := InstanceActive(socket); err == nil {
		t.Fatal("untrusted lock accepted")
	}
}
