package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
)

// Detach transfers ownership of a child only after status identifies that
// exact process. Failed starts may signal this child, never a PID from status.
func Detach(ctx context.Context, c *protocol.Catalog, socket string) (string, error) {
	dir := filepath.Dir(socket)
	logPath := filepath.Join(dir, "app.log")
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("resolve executable (log %s): %w", logPath, err)
	}
	msg, err := detach(ctx, c, socket, logPath, exe)
	if err != nil {
		return "", fmt.Errorf("start application (log %s): %w", logPath, err)
	}
	return msg, nil
}

func detach(ctx context.Context, c *protocol.Catalog, socket, logPath, exe string) (string, error) {
	startup, finish := context.WithTimeout(ctx, startupTimeout)
	defer finish()
	dir := filepath.Dir(socket)
	if err := ensureDirectory(dir); err != nil {
		return "", err
	}
	if err := startup.Err(); err != nil {
		return "", err
	}
	args, err := foregroundArgs(c, dir)
	if err != nil {
		return "", err
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(), "MPCRM_DETACHED_START=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	// A nil Cmd.Stdin reads from the null device.
	output, err := openPrivateFile(logPath, os.O_WRONLY|os.O_APPEND)
	if err != nil {
		return "", err
	}
	cmd.Stdout, cmd.Stderr = output, output
	err = cmd.Start()
	closeErr := output.Close()
	if err != nil {
		return "", err
	}

	probe, cancelProbe := context.WithCancel(startup)
	defer cancelProbe()
	exited := make(chan struct{})
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(exited)
		cancelProbe()
	}()
	status, err := readyInstance(probe, c, socket, cmd.Process.Pid)
	err = errors.Join(err, closeErr)
	select {
	case <-exited:
		var exit *exec.ExitError
		if errors.As(waitErr, &exit) && exit.ExitCode() == ChildCollisionExit {
			return "", ErrAlreadyRunning
		}
		if waitErr != nil {
			return "", fmt.Errorf("child PID %d exited during startup: %w", cmd.Process.Pid, waitErr)
		}
		return "", fmt.Errorf("child PID %d exited during startup", cmd.Process.Pid)
	default:
	}
	if err == nil {
		err = startup.Err()
	}
	if err != nil {
		return "", errors.Join(err, terminateChild(cmd.Process, exited))
	}
	return fmt.Sprintf("Application ready (PID %d, instance %s). Log: %s", cmd.Process.Pid, status, logPath), nil
}

// Use catalog aliases for re-execution. A valid future catalog may change
// the defaults for background execution and output.
func foregroundArgs(c *protocol.Catalog, dir string) ([]string, error) {
	globals := c.Globals()
	runtimeField := globals["runtimeDir"]
	if runtimeField.CLI == nil || len(runtimeField.CLI.Flags) == 0 {
		return nil, errors.New("missing runtime directory flag in catalog")
	}
	args := []string{runtimeField.CLI.Flags[0], dir}
	output := globals["output"]
	if output.Default != "text" {
		if output.CLI == nil || len(output.CLI.Flags) == 0 {
			return nil, errors.New("missing output format flag in catalog")
		}
		args = append(args, output.CLI.Flags[0], "text")
	}
	args = append(args, "start")
	start, _ := c.Command("start")
	detach := start.Params["detach"]
	if detach.Default != false {
		if detach.CLI == nil || len(detach.CLI.Flags) == 0 {
			return nil, errors.New("missing detach flag in catalog")
		}
		args = append(args, detach.CLI.Flags[0]+"=false")
	}
	return args, nil
}

func readyInstance(ctx context.Context, c *protocol.Catalog, socket string, pid int) (string, error) {
	client := control.NewClient(socket, c)
	for {
		var result map[string]any
		err := client.Call(ctx, "status", map[string]any{}, func(e control.Event) error {
			if e.Type == "result" {
				result = e.Data
			}
			return nil
		})
		if err == nil {
			id, idErr := protocol.Value[string](result, "instanceId")
			gotPID, pidErr := protocol.Value[int64](result, "pid")
			version, versionErr := protocol.Value[int64](result, "protocolVersion")
			state, stateErr := protocol.Value[string](result, "applicationState")
			if e := errors.Join(idErr, pidErr, versionErr, stateErr); e != nil {
				return "", e
			}
			if version != int64(c.Version()) || id == "" {
				return "", errors.New("incompatible status response")
			}
			if gotPID != int64(pid) {
				return "", ErrAlreadyRunning
			}
			if state != "ready" {
				return "", fmt.Errorf("child application is %s", state)
			}
			return id, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ECONNREFUSED) {
			return "", err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(statusInterval):
		}
	}
}

func terminateChild(child *os.Process, exited <-chan struct{}) error {
	signalErr := child.Signal(syscall.SIGTERM)
	select {
	case <-exited:
		return nil
	case <-time.After(shutdownGrace):
	}
	if err := child.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return fmt.Errorf("cannot terminate child PID %d: %w", child.Pid, errors.Join(signalErr, err))
	}
	<-exited
	return nil
}
