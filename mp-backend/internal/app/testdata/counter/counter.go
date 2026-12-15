// Package counter is an integration-test service, never included in the mpcrm executable.
// A single background goroutine owns a counter until App explicitly stops it.
package counter

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
)

type Actions struct {
	Start func(*cobra.Command, string) error
	Next  func(*cobra.Command, []string) error
}

func (a Actions) Commands() *cobra.Command {
	root := &cobra.Command{Use: "counter", Short: "Operate the test counter"}
	start := &cobra.Command{Use: "start SEED_FILE", Short: "Start a counter from a file in the caller's directory", Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error { return a.Start(cmd, args[0]) }}
	var labels []string
	next := &cobra.Command{Use: "next", Short: "Read and advance the counter", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return a.Next(cmd, labels) }}
	next.Flags().StringArrayVarP(&labels, "label", "l", nil, "Label one output item")
	root.AddCommand(start, next)
	return root
}

type runner struct {
	requests      chan chan int
	done, stopped chan struct{}
}

type Service struct {
	mu     sync.Mutex
	active *runner
}

func (s *Service) Commands() *cobra.Command { return (Actions{s.start, s.next}).Commands() }

func (s *Service) start(cmd *cobra.Command, path string) error {
	if !filepath.IsAbs(path) {
		path = filepath.Join(cli.WorkingDir(cmd.Context()), path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return &cli.CommandError{Code: "INVALID_SEED", Message: "Cannot read seed file", ExitCode: 1}
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active != nil {
		return &cli.CommandError{Code: "ALREADY_RUNNING", Message: "Counter already running", ExitCode: 1}
	}
	r := &runner{make(chan chan int), make(chan struct{}), make(chan struct{})}
	s.active = r
	go func() {
		defer close(r.stopped)
		for {
			select {
			case <-r.done:
				return
			case reply := <-r.requests:
				n++
				reply <- n
			}
		}
	}()
	return nil
}

func (s *Service) next(cmd *cobra.Command, labels []string) error {
	s.mu.Lock()
	r := s.active
	s.mu.Unlock()
	if r == nil {
		return &cli.CommandError{Code: "STOPPED", Message: "Counter stopped", ExitCode: 1}
	}
	ctx := cmd.Context()
	reply := make(chan int, 1)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-r.done:
		return context.Canceled
	case r.requests <- reply:
	}
	var n int
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-r.done:
		return context.Canceled
	case n = <-reply:
	}
	for _, label := range labels {
		if err := cli.Item(ctx, label, map[string]any{"label": label, "value": n}); err != nil {
			return err
		}
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "%d\n", n)
	return err
}

func (s *Service) Stop(ctx context.Context) error {
	s.mu.Lock()
	r := s.active
	if r != nil {
		close(r.done)
		s.active = nil
	}
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	select {
	case <-r.stopped:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
