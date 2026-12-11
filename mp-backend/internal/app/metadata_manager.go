package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/jsonutil"
	"mpcrm/resources"
)

func (s *catalogService) candidate(objects map[string]json.RawMessage) (*metadata.Catalog, error) {
	var files fs.FS
	if s.directory != "" {
		root, err := os.OpenRoot(s.directory)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		files = root.FS()
	}
	return metadata.LoadObjects(resources.Factory(), files, objects)
}

// Readers only acquire a committed immutable snapshot. The files are never
// parsed on the GET path and an unsuccessful validation cannot poison the cache.
func (s *catalogService) View(ctx context.Context) (metadata.ManagerView, error) {
	if err := ctx.Err(); err != nil {
		return metadata.ManagerView{}, err
	}
	c := s.active.Load()
	if c == nil {
		return metadata.ManagerView{}, errors.New("CRM metadata unavailable")
	}
	return c.ManagerView(), nil
}
func (s *catalogService) recoverPending(ctx context.Context) error {
	pending, err := hasObjectSave(s.stateDir)
	if err != nil || !pending {
		return err
	}
	committed, err := s.current(ctx)
	if err != nil {
		s.active.Store(nil)
		return err
	}
	if err = recoverObjectSave(s.directory, s.stateDir, committed); err != nil {
		s.active.Store(nil)
		return err
	}
	if active := s.active.Load(); active == nil || active.Digest() != committed {
		// A previous attempt may have lost the COMMIT reply and withdrawn its
		// cache. A retry can recover without a restart or a second SQL migration.
		// Leave manually edited definitions to explicit operator publication.
		s.active.Store(nil)
		recovered, err := s.candidate(nil)
		if err == nil && recovered.Digest() == committed {
			s.active.Store(recovered)
		}
	}
	return nil
}

// Submit takes complete instance documents for the objects in this explicit save.
// Factory definitions remain immutable. The private journal bridges the SQL
// transaction and filesystem replacement in case the daemon loses the commit reply.
func (s *catalogService) Submit(ctx context.Context, expected string, objects map[string]json.RawMessage) (string, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return "", err
	}
	c := s.active.Load()
	if c == nil {
		return "", errors.New("CRM metadata unavailable")
	}
	if expected == "" || expected != c.Digest() {
		return "", metadata.ErrRevisionConflict
	}
	if len(objects) == 0 {
		return "", metadata.ErrInvalidChange
	}
	if s.directory == "" {
		return "", errors.New("instance metadata directory is not configured")
	}
	disk, err := s.candidate(nil)
	if err != nil {
		return "", err
	}
	if disk.Digest() != expected {
		return "", metadata.ErrRevisionConflict
	}
	next, err := s.candidate(objects)
	if err != nil {
		if errors.Is(err, metadata.ErrChangeForbidden) {
			return "", err
		}
		return "", fmt.Errorf("%w: %v", metadata.ErrInvalidChange, err)
	}
	if next.Digest() == expected {
		// Even a no-op must not acknowledge an already superseded publication.
		accepted, err := s.current(ctx)
		if err != nil {
			return "", err
		}
		if accepted != expected {
			s.active.Store(nil)
			return "", metadata.ErrRevisionConflict
		}
		return expected, nil
	}
	if err = stageObjectSave(s.directory, s.stateDir, expected, next.Digest(), objects); err != nil {
		return "", err
	}
	// An operator may have edited a source between the initial compile and the
	// journal's preimage capture. Do not commit using the superseded input.
	check, err := s.candidate(nil)
	if err != nil || check.Digest() != expected {
		return "", errors.Join(metadata.ErrRevisionConflict, err, recoverObjectSave(s.directory, s.stateDir, expected))
	}
	if err = s.apply(ctx, next, false, expected); err != nil {
		// SQL commit acknowledgement can be lost. Trust only the accepted database
		// fingerprint when deciding whether to publish a pending set of files.
		recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		accepted, readErr := s.current(recovery)
		if readErr != nil {
			s.active.Store(nil)
			return "", fmt.Errorf("cannot determine publication after save failed (%v): %w", err, readErr)
		}
		if accepted != next.Digest() {
			if accepted != expected {
				s.active.Store(nil)
				if errors.Is(err, metadata.ErrRevisionConflict) {
					// SQL compared the digest under its lock and rejected this
					// transaction before DDL. Discard only our uncommitted journal.
					if cleanupErr := recoverObjectSave(s.directory, s.stateDir, expected); cleanupErr != nil {
						return "", fmt.Errorf("discard stale save: %w", cleanupErr)
					}
					fresh, loadErr := s.candidate(nil)
					if loadErr == nil && fresh.Digest() == accepted {
						s.active.Store(fresh)
					}
					return "", err
				}
			}
			if cleanupErr := recoverObjectSave(s.directory, s.stateDir, accepted); cleanupErr != nil {
				s.active.Store(nil)
				return "", fmt.Errorf("recover pending publication: %w", cleanupErr)
			}
			return "", err
		}
	}
	if err = recoverObjectSave(s.directory, s.stateDir, next.Digest()); err != nil {
		s.active.Store(nil)
		return "", err
	}
	s.active.Store(next)
	return next.Digest(), nil
}

type catalogClientCommands struct{ forward func(*cobra.Command) error }

func (a catalogClientCommands) Commands() *cobra.Command {
	g := (catalogActions{a.forward, a.forward}).Commands()
	attachManagerCommands(g, a.forward, func(c *cobra.Command, _ []string) error { return a.forward(c) })
	return g
}
func attachManagerCommands(g *cobra.Command, view func(*cobra.Command) error, save func(*cobra.Command, []string) error) {
	g.AddCommand(&cobra.Command{Use: "view", Short: "Show the protected object manager catalog", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return view(cmd) }},
		&cobra.Command{Use: "save <publication> <object-documents-json>", Short: "Save and publish a set of object definitions", Args: cobra.ExactArgs(2), RunE: save})
}
func (s *catalogService) viewCommand(cmd *cobra.Command) error {
	view, err := s.View(cmd.Context())
	if err != nil {
		return err
	}
	return json.NewEncoder(cmd.OutOrStdout()).Encode(view)
}
func (s *catalogService) saveCommand(cmd *cobra.Command, args []string) error {
	values, err := jsonutil.ParseObject([]byte(args[1]))
	if err != nil {
		return metadata.ErrInvalidChange
	}
	objects := make(map[string]json.RawMessage, len(values))
	for k, v := range values {
		objects[k], err = json.Marshal(v)
		if err != nil {
			return err
		}
	}
	result, err := s.Submit(cmd.Context(), args[0], objects)
	if err != nil {
		return err
	}
	if _, err = fmt.Fprintln(cmd.OutOrStdout(), result); err != nil {
		return err
	}
	return cli.SetResult(cmd.Context(), map[string]string{"revision": result})
}
