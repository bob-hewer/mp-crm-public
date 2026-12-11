//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The test executable has the same entry point as mpcrm, including when a
// detached parent re-execs itself. This also instruments the child under -race.
func TestMain(m *testing.M) {
	if os.Getenv("MPCRM_PROCESS_TEST") == "1" {
		main()
	}
	os.Exit(m.Run())
}

func process(ctx context.Context, dir string, args ...string) *exec.Cmd {
	args = append([]string{"--runtime-dir", dir}, args...)
	cmd := exec.CommandContext(ctx, os.Args[0], args...)
	cmd.Env = append(os.Environ(), "MPCRM_PROCESS_TEST=1", "GORACE=atexit_sleep_ms=0")
	return cmd
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	return -1
}

func expectExit(t *testing.T, ctx context.Context, dir string, want int, args ...string) string {
	t.Helper()
	output, err := process(ctx, dir, args...).CombinedOutput()
	if code := exitCode(err); code != want {
		t.Fatalf("%v: expected %d, got %d: %s (%v)", args, want, code, output, err)
	}
	return string(output)
}

// A held lock distinguishes an unavailable control socket from a stopped instance.
func TestStatusDuringStartup(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	lock, err := os.OpenFile(filepath.Join(dir, "daemon.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if got := expectExit(t, ctx, dir, 0, "status"); got != "Server is running, control interface unavailable\n" {
		t.Fatal(got)
	}
}

func TestDetachedLifecycleAndClientSignals(t *testing.T) {
	// Keep sockaddr_un short regardless of the length of t.Name() or the checkout.
	dir, err := os.MkdirTemp("", "mp-cli-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	expectExit(t, ctx, dir, 0, "help", "echo")
	expectExit(t, ctx, dir, 2, "echo")
	expectExit(t, ctx, dir, 1, "shutdown")
	if got := expectExit(t, ctx, dir, 0, "status"); got != "Server is not running\n" {
		t.Fatalf("offline status: %q", got)
	}
	raw := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status")
	var offline struct {
		Type string
		OK   bool
		Data struct{ ApplicationState string }
	}
	if err := json.Unmarshal([]byte(raw), &offline); err != nil || offline.Type != "result" || !offline.OK || offline.Data.ApplicationState != "stopped" {
		t.Fatalf("invalid offline status: %q", raw)
	}
	if _, err := os.Stat(filepath.Join(dir, "daemon.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("offline CLI created a lock: %v", err)
	}

	type outcome struct {
		code   int
		output string
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			output, err := process(ctx, dir, "start", "-d").CombinedOutput()
			results <- outcome{exitCode(err), string(output)}
		}()
	}
	// Shut down only the instance in this test's private directory, including
	// when an assertion fails before its normal shutdown.
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = process(cleanup, dir, "shutdown").Run()
	}()
	first, second := <-results, <-results
	if first.code != 0 {
		first, second = second, first
	}
	if first.code != 0 || second.code != 1 || !strings.Contains(second.output, "already_running") {
		t.Fatalf("concurrent launch: %+v, %+v", first, second)
	}
	if !strings.Contains(first.output, filepath.Join(dir, "app.log")) {
		t.Fatal(first.output)
	}
	status := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status")
	var snapshot struct {
		Type string
		OK   bool
		Data struct {
			InstanceID       string
			ApplicationState string

			PID int
		}
	}
	if err := json.Unmarshal([]byte(status), &snapshot); err != nil {
		t.Fatal(err, status)
	}
	if snapshot.Type != "result" || !snapshot.OK || snapshot.Data.InstanceID == "" || snapshot.Data.ApplicationState != "ready" || snapshot.Data.PID <= 0 {
		t.Fatalf("unexpected status: %s", status)
	}

	for _, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		echo := process(ctx, dir, "--output", "ndjson", "echo", "-t", "hello", "--interval-ms", "5000")
		stdout, err := echo.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		var diagnostic bytes.Buffer
		echo.Stderr = &diagnostic
		if err := echo.Start(); err != nil {
			t.Fatal(err)
		}
		reader := bufio.NewReader(stdout)
		firstEvent, err := reader.ReadString('\n')
		if err != nil || !strings.Contains(firstEvent, `"event":"item"`) {
			echo.Process.Kill()
			echo.Wait()
			t.Fatalf("missing first event: %q, %v", firstEvent, err)
		}
		if err := echo.Process.Signal(sig); err != nil {
			t.Error(err)
		}
		if code := exitCode(echo.Wait()); code != 128+int(sig) {
			t.Fatalf("signal %v: exit %d: %s", sig, code, diagnostic.String())
		}
		if current := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status"); !strings.Contains(current, snapshot.Data.InstanceID) {
			t.Fatal("instance identity changed", current)
		}
	}

	if got := expectExit(t, ctx, dir, 0, "echo", "-t", "hello", "-n", "1"); got != "hello\nItems sent: 1\n" {
		t.Fatalf("echo did not end normally: %q", got)
	}
	if current := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status"); !strings.Contains(current, snapshot.Data.InstanceID) {
		t.Fatalf("End stopped or replaced the server: %s", current)
	}
	progress := expectExit(t, ctx, dir, 0, "shutdown")
	if !strings.HasPrefix(progress, "Waiting for active commands\n") || !strings.HasSuffix(progress, "Shutting down\n") {
		t.Fatalf("unexpected shutdown progress: %q", progress)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		_, sockErr := os.Stat(filepath.Join(dir, "control.sock"))
		if errors.Is(sockErr, os.ErrNotExist) && processExited(snapshot.Data.PID) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("PID %d or socket still active after shutdown", snapshot.Data.PID)
}

// Container init may defer collecting an orphan's exit status.
func processExited(pid int) bool {
	state, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	_, fields, ok := strings.Cut(string(state), ") ")
	return ok && strings.HasPrefix(fields, "Z ")
}

func TestForegroundSignalDrainsProcess(t *testing.T) {
	dir, err := os.MkdirTemp("", "mp-cli-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	server := process(ctx, dir, "start")
	var logs bytes.Buffer
	server.Stderr = &logs
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	finished := false
	defer func() {
		if !finished {
			server.Process.Kill()
			server.Wait()
		}
	}()
	for {
		if err := ctx.Err(); err != nil {
			t.Fatal(err)
		}
		if output, err := process(ctx, dir, "--output", "ndjson", "status").Output(); err == nil && bytes.Contains(output, []byte(`"applicationState":"ready"`)) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := server.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	err = server.Wait()
	finished = true
	if err != nil || logs.Len() == 0 {
		t.Fatalf("foreground shutdown: %v, logs %q", err, logs.String())
	}
	for file, mode := range map[string]os.FileMode{"daemon.lock": 0600, ".": 0700} {
		info, err := os.Stat(filepath.Join(dir, file))
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("unexpected %s permissions: %v, %v", file, info, err)
		}
	}
}
