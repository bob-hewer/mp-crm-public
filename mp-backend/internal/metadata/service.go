package metadata

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/statefile"
)

// A daemon publishes only committed models. Holding the lock through activation
// prevents a slower local publisher from reinstalling an older in-memory copy.
type Service struct {
	directory, stateDir string
	apply               func(context.Context, *metadata.Catalog, bool, string) error
	current             func(context.Context) (string, error)
	prepareRecords      func(*metadata.Catalog)
	LegacyACL           func(context.Context) (map[string]records.ObjectACL, error)
	PublishObjectACL    func(context.Context, *metadata.Catalog, string, iam.Principal, string) error
	publishLock         sync.Mutex
	active              atomic.Pointer[metadata.Catalog]
}

func NewService(dir, state string, apply func(context.Context, *metadata.Catalog, bool, string) error, current func(context.Context) (string, error)) *Service {
	return &Service{directory: dir, stateDir: state, apply: apply, current: current}
}

// Activation keeps every request-time metadata view ready before exposing
// the new digest, whether publication or journal recovery supplied it.
func (s *Service) activate(c *metadata.Catalog) {
	if c != nil && s.prepareRecords != nil {
		s.prepareRecords(c)
	}
	s.active.Store(c)
}

func (s *Service) Snapshot() *metadata.Catalog { return s.active.Load() }

// PrepareRecords registers the record projection built before activation.
// Configure this during application assembly, before publication begins.
func (s *Service) PrepareRecords(prepare func(*metadata.Catalog)) { s.prepareRecords = prepare }

func (s *Service) Publish(ctx context.Context) error {
	_, err := s.publishCatalog(ctx)
	return err
}

func (s *Service) publishCatalog(ctx context.Context) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return nil, err
	}
	c, err := s.candidate(sourceChanges{})
	if err != nil {
		return nil, fmt.Errorf("load CRM definitions: %w", err)
	}
	if err = os.MkdirAll(s.stateDir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(s.stateDir, "installed")
	data, err := os.ReadFile(path)
	firstAllowed := errors.Is(err, os.ErrNotExist)
	if !firstAllowed && (err != nil || string(data) != "v1\n") {
		return nil, fmt.Errorf("cannot verify CRM installation marker at %s", path)
	}
	var expected string
	if active := s.active.Load(); active != nil {
		expected = active.Digest()
	}
	changes, err := s.normalizeSource()
	if err != nil {
		return nil, err
	}
	legacy, legacyBase, err := s.importLegacyACL(ctx, c)
	if err != nil {
		return nil, err
	}
	if len(legacy) > 0 {
		if changes.ACL == nil {
			changes.ACL = legacy
		} else {
			maps.Copy(changes.ACL, legacy)
		}
	}
	sourceDigest := c.Digest()
	files := len(changes.Objects)+len(changes.ACL) > 0
	if files {
		c, err = s.candidate(changes)
		if err != nil {
			return nil, err
		}
	}
	base := legacyBase
	if files && base == "" {
		if s.current == nil {
			return nil, errors.New("missing metadata publication reader")
		}
		base, err = s.current(ctx)
		if err != nil {
			return nil, err
		}
	}
	if files || legacyBase != "" {
		if expected != "" && expected != base {
			s.activate(nil)
			return nil, metadata.ErrRevisionConflict
		}
		expected = base
	}
	stage := func() error { return s.stage(changes, base, c.Digest(), sourceDigest) }
	if files && base != c.Digest() {
		if err = stage(); err != nil {
			return nil, err
		}
	}
	if err = s.apply(ctx, c, firstAllowed, expected); err != nil {
		if files && base != c.Digest() || legacyBase != "" {
			s.activate(nil)
		} else if prior := s.Snapshot(); prior != nil {
			// A failed operator apply may have lost the COMMIT reply. The
			// previous policy is safe to serve only while it is still accepted.
			accepted, readErr := s.committedAfterError(ctx)
			if readErr != nil || accepted != prior.Digest() {
				s.activate(nil)
			}
		}
		return nil, err
	}
	if files {
		// With equal digests the receipt cannot distinguish rollback from
		// commit. Authorize and verify SQL first, then journal the file cleanup.
		if base == c.Digest() {
			if err = stage(); err != nil {
				s.activate(nil)
				return nil, err
			}
		}
		if err = recoverObjectSave(s.directory, s.stateDir, c.Digest()); err != nil {
			s.activate(nil)
			return nil, err
		}
	}
	// A crash between database commit and marker creation is safe: the database
	// already contains a receipt and its schema and factory rows must verify.
	if firstAllowed {
		if err = statefile.CreateMarker(s.stateDir, "installed", "v1"); err != nil {
			return nil, err
		}
	}
	s.activate(c)
	return c, nil
}

type catalogActions struct{ status, apply func(*cobra.Command) error }

func (a catalogActions) Commands() *cobra.Command {
	g := &cobra.Command{Use: "metadata", Short: "CRM metadata commands"}
	for _, item := range []struct {
		name, desc string
		run        func(*cobra.Command) error
	}{
		{"status", "Show the active CRM metadata revision", a.status},
		{"apply", "Validate instance definitions and publish compatible schema changes", a.apply},
	} {
		g.AddCommand(&cobra.Command{Use: item.name, Short: item.desc, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return item.run(cmd) }})
	}
	return g
}

func (s *Service) Commands() *cobra.Command {
	g := catalogCommands(s.active.Load, s.publishCatalog)
	attachManagerCommands(g, s.viewCommand, s.saveCommand)
	return g
}

func catalogCommands(current func() *metadata.Catalog, publish func(context.Context) (*metadata.Catalog, error)) *cobra.Command {
	report := func(cmd *cobra.Command, c *metadata.Catalog) error {
		if c == nil {
			return errors.New("CRM metadata is unavailable")
		}
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), c.Digest()); err != nil {
			return err
		}
		return cli.SetResult(cmd.Context(), map[string]string{"revision": c.Digest()})
	}
	return (catalogActions{
		status: func(cmd *cobra.Command) error {
			return report(cmd, current())
		},
		apply: func(cmd *cobra.Command) error {
			committed, err := publish(cmd.Context())
			if err != nil {
				return fmt.Errorf("publish metadata: %w", err)
			}
			return report(cmd, committed)
		},
	}).Commands()
}
