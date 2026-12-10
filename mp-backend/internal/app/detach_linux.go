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

	"mpcrm/internal/cli"
)

// Detach transfers ownership of a child only after status identifies that
// exact process. Failed starts may signal this child, never a PID from status.
func Detach(ctx context.Context, c *cli.Catalog, socket string) (string, error) {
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

func detach(ctx context.Context, c *cli.Catalog, socket, logPath, exe string) (string, error) {
	startup, finish := context.WithTimeout(ctx, startupTimeout)
	defer finish()
	dir := filepath.Dir(socket)
	if err := ensureDirectory(dir); err != nil {
		return "", err
	}
	if err := startup.Err(); err != nil {
		return "", err
	}
	args, err := c.ForegroundArgs(dir)
	if err != nil {
		return "", err
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(), "MPCRM_DETACHED_START=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	// A nil Cmd.Stdin reads from the null device.
	output, err := openPrivateFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND)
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

func readyInstance(ctx context.Context, c *cli.Catalog, socket string, pid int) (string, error) {
	client := cli.NewClient(socket, c)
	for {
		instance, err := client.Instance(ctx)
		if err == nil {
			if instance.PID != int64(pid) {
				return "", ErrAlreadyRunning
			}
			if instance.State != "ready" {
				return "", fmt.Errorf("child application is %s", instance.State)
			}
			return instance.ID, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if !cli.IsOffline(err) {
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
