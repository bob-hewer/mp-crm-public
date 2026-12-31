//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/config"
)

var services = flag.Bool("services", false, "run process tests requiring PostgreSQL and Redis")

// The test executable has the same entry point as mpcrm, including when a
// detached parent re-execs itself. This also instruments the child under -race.
func TestMain(m *testing.M) {
	if os.Getenv("MPCRM_PROCESS_TEST") == "1" {
		main()
	}

	flag.Parse()
	if *services {
		// All process tests use the same disposable database. Its encrypted
		// connections and file markers belong to one installation across restarts.
		dir, err := os.MkdirTemp("", "mp-cli-install-")
		if err != nil {
			panic(err)
		}
		defer os.RemoveAll(dir)
		for key, sub := range map[string]string{"XDG_STATE_HOME": "state", "METADATA_DIR": "metadata", "STORAGE_DIR": "storage"} {
			path := filepath.Join(dir, sub)
			if err := os.Mkdir(path, 0700); err != nil {
				panic(err)
			}
			if err := os.Setenv(key, path); err != nil {
				panic(err)
			}
		}
	}
	m.Run()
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

type statusData struct {
	InstanceID       string
	ApplicationState string
	PID              int
	ProtocolVersion  int
}

func statusResult(t *testing.T, raw string) statusData {
	t.Helper()
	var status statusData
	ended := false
	for _, line := range strings.Split(strings.TrimSuffix(raw, "\n"), "\n") {
		var frame struct {
			Type     string
			ExitCode *int
			Data     statusData
		}
		if err := json.Unmarshal([]byte(line), &frame); err != nil || ended {
			t.Fatalf("invalid status stream: %q", raw)
		}
		switch frame.Type {
		case "output", "item":
		case "result":
			if frame.ExitCode == nil || *frame.ExitCode != 0 {
				t.Fatalf("failed status: %s", line)
			}
			ended, status = true, frame.Data
		default:
			t.Fatalf("unexpected status frame: %s", line)
		}
	}
	if !ended {
		t.Fatalf("missing status result: %q", raw)
	}
	return status
}

func TestCobraLocalActionsNeedNoRuntime(t *testing.T) {
	t.Setenv("MPCRM_ENV_FILE", filepath.Join(t.TempDir(), "missing.env"))
	dir := filepath.Join(t.TempDir(), "never-created")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, args := range [][]string{nil, {"--help"}, {"help", "echo"}, {"help", "postgres", "status"}, {"help", "redis", "status"}, {"completion", "bash"}, {"--version"}, {"__complete", "ec"}} {
		if out := expectExit(t, ctx, dir, 0, args...); strings.TrimSpace(out) == "" {
			t.Fatalf("no output: %v", args)
		}
	}
	expectExit(t, ctx, dir, 2, "echo", "--count", "bad", "-t", "hello")
	if out := expectExit(t, ctx, dir, 1, "echo", "-t", "hello"); !strings.Contains(out, "mpcrm start") {
		t.Fatalf("missing start hint: %s", out)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("local action created runtime: %v", err)
	}
}

func TestStartupRequiresServerConfiguration(t *testing.T) {
	t.Setenv("MPCRM_ENV_FILE", filepath.Join(t.TempDir(), "missing.env"))
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	out := expectExit(t, ctx, dir, 1, "start")
	if strings.TrimSpace(out) == "" {
		t.Fatal("missing startup diagnostic")
	}
	if got := expectExit(t, ctx, dir, 0, "status"); got != "Server is not running\n" {
		t.Fatal(got)
	}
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

func activateInstallation(t *testing.T, ctx context.Context, dir string) statusData {
	t.Helper()
	get := func() statusData { return statusResult(t, expectExit(t, ctx, dir, 0, "--output", "ndjson", "status")) }
	before := get()
	if before.ApplicationState == "migration_required" {
		if text := expectExit(t, ctx, dir, 0, "migrate", "status"); text != "required\n" {
			t.Fatal(text)
		}
		expectExit(t, ctx, dir, 1, "metadata", "status")
		expectExit(t, ctx, dir, 0, "migrate", "--start")
	}
	if text := expectExit(t, ctx, dir, 0, "migrate", "status"); text != "current\n" {
		t.Fatal(text)
	}
	after := get()
	if after.ApplicationState != "ready" || after.InstanceID != before.InstanceID {
		t.Fatalf("activation: %+v -> %+v", before, after)
	}
	return after
}

func TestOperatorMaintenanceSurvivesProcessRestart(t *testing.T) {
	if !*services {
		t.Skip("requires -services and configured PostgreSQL and Redis")
	}
	t.Setenv("HTTP_ENABLED", "false")
	dir, err := os.MkdirTemp("", "mp-ops-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	defer func() { _ = process(ctx, dir, "shutdown").Run() }()
	expectExit(t, ctx, dir, 0, "start", "-d")
	initial := activateInstallation(t, ctx, dir)
	for _, action := range [][]string{{"migrate"}, {"cache", "clear"}} {
		message := expectExit(t, ctx, dir, 1, append([]string{"--output", "ndjson"}, action...)...)
		if !strings.Contains(message, "APPLICATION_RUNNING") || !strings.Contains(message, "maintenance enter") {
			t.Fatal(message)
		}
	}
	enter := statusResult(t, expectExit(t, ctx, dir, 0, "--output", "ndjson", "maintenance", "enter"))
	if enter.ApplicationState != "maintenance" || enter.InstanceID != initial.InstanceID {
		t.Fatal(enter)
	}
	expectExit(t, ctx, dir, 1, "postgres", "status")
	expectExit(t, ctx, dir, 1, "redis", "status")
	expectExit(t, ctx, dir, 0, "shutdown")
	for !processExited(initial.PID) {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	expectExit(t, ctx, dir, 0, "start", "-d")
	pending := statusResult(t, expectExit(t, ctx, dir, 0, "--output", "ndjson", "status"))
	if pending.ApplicationState != "maintenance" || pending.InstanceID == initial.InstanceID {
		t.Fatal(pending)
	}
	expectExit(t, ctx, dir, 1, "migrate", "--start")
	expectExit(t, ctx, dir, 0, "cache", "clear")
	key := filepath.Join(os.Getenv("XDG_STATE_HOME"), "mpcrm", "webhooks", "key")
	if err := os.Rename(key, key+".saved"); err != nil {
		t.Fatal(err)
	}
	if reply := expectExit(t, ctx, dir, 1, "migrate"); !strings.Contains(reply, "webhook key") {
		t.Fatal(reply)
	}
	if _, err := os.Stat(key); !os.IsNotExist(err) {
		t.Fatalf("lost key replaced: %v", err)
	}
	if err := os.Rename(key+".saved", key); err != nil {
		t.Fatal(err)
	}
	// A failed migration must leave both the operator channel and the pause intact.
	failure := migrateWithoutCatalogReceipt(t, ctx, dir)
	if !strings.Contains(failure, "MIGRATION_FAILED") || !strings.Contains(failure, "metadata") || !strings.Contains(failure, "retry mpcrm migrate") {
		t.Fatal(failure)
	}
	if report := expectExit(t, ctx, dir, 0, "status"); !strings.Contains(report, "Application maintenance") || !strings.Contains(report, "metadata") {
		t.Fatal(report)
	}

	// A legacy file added after activation must not affect migration or be retired.
	obj := filepath.Join(os.Getenv("METADATA_DIR"), "definition", "objects", "BrokenInput.json")
	if err := os.MkdirAll(filepath.Dir(obj), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(obj, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(obj)
	if state := statusResult(t, expectExit(t, ctx, dir, 0, "--output", "ndjson", "migrate")); state.ApplicationState != "maintenance" {
		t.Fatal(state)
	}
	if data, err := os.ReadFile(obj); err != nil || string(data) != "{" {
		t.Fatalf("legacy file changed: %q, %v", data, err)
	}

	expectExit(t, ctx, dir, 0, "maintenance", "leave")
	if current := activateInstallation(t, ctx, dir); current.InstanceID != pending.InstanceID {
		t.Fatal(current)
	}
}

// Hide the binding receipt only for the failed attempt on the disposable database.
func migrateWithoutCatalogReceipt(t *testing.T, ctx context.Context, dir string) string {
	t.Helper()
	cfg, err := config.Load("")
	if err != nil {
		t.Fatal(err)
	}
	db := cfg.Postgres
	address := url.URL{Scheme: "postgres", User: url.User(db.User), Host: net.JoinHostPort(db.Host, strconv.Itoa(db.Port)), Path: "/" + db.Database}
	settings, err := pgx.ParseConfig(address.String())
	if err != nil {
		t.Fatal(err)
	}
	settings.Password = db.Password
	conn, err := pgx.ConnectConfig(ctx, settings)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(t.Context())
	if _, err := conn.Exec(ctx, "ALTER VIEW mpcrm_metadata.binding_receipt RENAME TO hidden_receipt"); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := conn.Exec(t.Context(), "ALTER VIEW mpcrm_metadata.hidden_receipt RENAME TO binding_receipt"); err != nil {
			t.Fatal(err)
		}
	}()
	return expectExit(t, ctx, dir, 1, "--output", "ndjson", "migrate")
}

func TestDetachedLifecycleAndClientSignals(t *testing.T) {
	if !*services {
		t.Skip("requires -services and configured PostgreSQL and Redis")
	}
	t.Setenv("HTTP_ENABLED", "false")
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
	if offline := statusResult(t, raw); offline.ApplicationState != "stopped" {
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
	snapshot := activateInstallation(t, ctx, dir)
	if snapshot.InstanceID == "" || snapshot.ApplicationState != "ready" || snapshot.PID <= 0 || snapshot.ProtocolVersion != 3 {
		t.Fatalf("unexpected status: %+v", snapshot)
	}

	for _, service := range []string{"postgres", "redis"} {
		raw := expectExit(t, ctx, dir, 0, "--output", "ndjson", service, "status")
		lines := strings.Split(strings.TrimSpace(raw), "\n")
		var result struct {
			Type     string
			ExitCode *int
			Data     struct{ Connected bool }
		}
		if err := json.Unmarshal([]byte(lines[len(lines)-1]), &result); err != nil ||
			result.Type != "result" || result.ExitCode == nil || *result.ExitCode != 0 || !result.Data.Connected {
			t.Fatalf("%s status: %q", service, raw)
		}
	}

	// Each request gets fresh Cobra flags and its own output stream.
	type echoRun struct {
		text, output string
		count        int
		err          error
	}
	echoes := make(chan echoRun, 6)
	for i := 1; i <= 6; i++ {
		go func(n int) {
			text := "--quoted α " + strconv.Itoa(n)
			b, err := process(ctx, dir, "echo", "-t", text, "-n", strconv.Itoa(n), "--interval-ms", "1").CombinedOutput()
			echoes <- echoRun{text, string(b), n, err}
		}(i)
	}
	for range 6 {
		got := <-echoes
		want := strings.Repeat(got.text+"\n", got.count) + "Items sent: " + strconv.Itoa(got.count) + "\n"
		if got.err != nil || got.output != want {
			t.Fatalf("concurrent echo %d: %q, %v", got.count, got.output, got.err)
		}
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
		if err != nil || !strings.Contains(firstEvent, `"type":"item"`) {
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
		if current := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status"); !strings.Contains(current, snapshot.InstanceID) {
			t.Fatal("instance identity changed", current)
		}
	}

	if got := expectExit(t, ctx, dir, 0, "echo", "-t", "hello", "-n", "1"); got != "hello\nItems sent: 1\n" {
		t.Fatalf("echo did not end normally: %q", got)
	}
	if current := expectExit(t, ctx, dir, 0, "--output", "ndjson", "status"); !strings.Contains(current, snapshot.InstanceID) {
		t.Fatalf("End stopped or replaced the server: %s", current)
	}
	progress := expectExit(t, ctx, dir, 0, "shutdown")
	if !strings.HasPrefix(progress, "Waiting for active commands\n") || !strings.HasSuffix(progress, "Shutting down\n") {
		t.Fatalf("unexpected shutdown progress: %q", progress)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		_, sockErr := os.Stat(filepath.Join(dir, "control.sock"))
		if errors.Is(sockErr, os.ErrNotExist) && processExited(snapshot.PID) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("PID %d or socket still active after shutdown", snapshot.PID)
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
	if !*services {
		t.Skip("requires -services and configured PostgreSQL and Redis")
	}
	// A CLI-only daemon can use PostgreSQL and Redis while the web port is occupied.
	t.Setenv("HTTP_ENABLED", "false")
	occupyHTTPPort(t)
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
		if output, err := process(ctx, dir, "--output", "ndjson", "status").Output(); err == nil && (bytes.Contains(output, []byte(`"applicationState":"ready"`)) || bytes.Contains(output, []byte(`"applicationState":"migration_required"`))) {
			activateInstallation(t, ctx, dir)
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

func occupyHTTPPort(t *testing.T) {
	t.Helper()
	t.Setenv("HTTP_HOST", "127.0.0.1")
	listener, err := net.Listen("tcp", "127.0.0.1:3200")
	if errors.Is(err, syscall.EADDRINUSE) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
}

// Startup must release the control socket and instance lock even when a later
// dependency fails after a previous one connected successfully.
func TestStartupFailureReleasesInstance(t *testing.T) {
	if !*services {
		t.Skip("requires -services and configured PostgreSQL and Redis")
	}
	for _, key := range []string{"DB_PASSWORD", "REDIS_PASSWORD", "HTTP listener"} {
		t.Run(key, func(t *testing.T) {
			dir, err := os.MkdirTemp("", "mp-init-")
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(dir)
			const marker = "wrong-private-test-value"
			if key == "HTTP listener" {
				// Exercise the bind failure even when this test runs first on an empty database.
				t.Setenv("HTTP_ENABLED", "false")
				expectExit(t, t.Context(), dir, 0, "start", "-d")
				initial := activateInstallation(t, t.Context(), dir)
				expectExit(t, t.Context(), dir, 0, "shutdown")
				for !processExited(initial.PID) {
					select {
					case <-time.After(10 * time.Millisecond):
					case <-t.Context().Done():
						t.Fatal(t.Context().Err())
					}
				}
				t.Setenv("HTTP_ENABLED", "true")
				occupyHTTPPort(t)
			} else {
				t.Setenv(key, marker)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			out := expectExit(t, ctx, dir, 1, "start")
			expected := map[string]string{"DB_PASSWORD": "PostgreSQL is unavailable", "REDIS_PASSWORD": "Redis is unavailable", "HTTP listener": "listen for HTTP"}
			if !strings.Contains(out, expected[key]) || strings.Contains(out, marker) {
				t.Fatalf("missing or unsafe startup diagnostic for %s", key)
			}
			if out := expectExit(t, ctx, dir, 0, "status"); out != "Server is not running\n" {
				t.Fatal(out)
			}
		})
	}
}
