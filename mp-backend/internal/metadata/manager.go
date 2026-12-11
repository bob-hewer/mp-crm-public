package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"

	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/jsonutil"
	"mpcrm/resources"
)

func (s *Service) candidate(changes sourceChanges) (*metadata.Catalog, error) {
	var files fs.FS
	if s.directory != "" {
		root, err := openSaveRoot(s.directory)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		files = root.FS()
	}
	return metadata.LoadChanges(resources.Factory(), files, changes.Objects, changes.ACL)
}

func (s *Service) normalizeSource() (sourceChanges, error) {
	if s.directory == "" {
		return sourceChanges{}, nil
	}
	root, err := openSaveRoot(s.directory)
	if err != nil {
		return sourceChanges{}, err
	}
	defer root.Close()
	objects, policies, err := metadata.NormalizeOverrides(resources.Factory(), root.FS())
	return sourceChanges{Objects: objects, ACL: policies}, err
}

// Check the source again after capturing the journal's preimages, before it
// becomes recoverable. This also protects equal-digest file normalization.
func (s *Service) stage(changes sourceChanges, base, next, observed string) error {
	return stageChecked(s.directory, s.stateDir, base, next, changes, func() error {
		check, err := s.candidate(sourceChanges{})
		if err != nil || check.Digest() != observed {
			return errors.Join(metadata.ErrRevisionConflict, err)
		}
		return nil
	})
}

// Readers only acquire a committed immutable snapshot. The files are never
// parsed on the GET path and an unsuccessful validation cannot poison the cache.
func (s *Service) View(ctx context.Context) (metadata.ManagerView, error) {
	if err := ctx.Err(); err != nil {
		return metadata.ManagerView{}, err
	}
	c := s.active.Load()
	if c == nil {
		return metadata.ManagerView{}, errors.New("CRM metadata unavailable")
	}
	return c.ManagerView(), nil
}
func (s *Service) recoverPending(ctx context.Context) error {
	pending, err := hasObjectSave(s.stateDir)
	if err != nil {
		s.activate(nil)
		return err
	}
	if !pending {
		return nil
	}
	committed, err := s.current(ctx)
	if err != nil {
		s.activate(nil)
		return err
	}
	if err = recoverObjectSave(s.directory, s.stateDir, committed); err != nil {
		s.activate(nil)
		return err
	}
	if active := s.active.Load(); active == nil || active.Digest() != committed {
		// A previous attempt may have lost the COMMIT reply and withdrawn its
		// cache. A retry can recover without a restart or a second SQL migration.
		// Leave manually edited definitions to explicit operator publication.
		s.activate(nil)
		recovered, err := s.candidate(sourceChanges{})
		if err == nil && recovered.Digest() == committed {
			s.activate(recovered)
		}
	}
	return nil
}

// Submit takes complete instance documents for the objects in this explicit save.
// Factory definitions remain immutable. The private journal bridges the SQL
// transaction and filesystem replacement in case the daemon loses the commit reply.
func (s *Service) Submit(ctx context.Context, expected string, objects map[string]json.RawMessage) (string, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return "", err
	}
	if active := s.Snapshot(); active == nil {
		return "", records.ErrUnavailable
	} else if expected == "" || active.Digest() != expected {
		return "", metadata.ErrRevisionConflict
	}
	if len(objects) == 0 {
		return "", metadata.ErrInvalidChange
	}
	root, err := openSaveRoot(s.directory)
	if err != nil {
		return "", err
	}
	defer root.Close()
	minimal, err := metadata.ObjectOverrides(resources.Factory(), root.FS(), objects)
	if err != nil {
		return "", invalidChange(err)
	}
	changes := sourceChanges{Objects: minimal}
	return s.save(ctx, expected, changes, nil)
}

// SubmitACL replaces the effective policy of one object under the same lock as
// schema changes. The SQL callback rechecks the administrator and live roles.
func (s *Service) SubmitACL(ctx context.Context, p iam.Principal, object string, policy records.ObjectACL) error {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return err
	}
	c := s.Snapshot()
	if c == nil || s.PublishObjectACL == nil {
		return records.ErrUnavailable
	}
	if !metadata.ValidObjectKey(object) {
		return records.ErrNotFound
	}
	if _, found := c.ObjectACL(object); !found {
		return records.ErrNotFound
	}
	minimal, err := c.ACLOverride(object, policy)
	if err != nil {
		return errors.Join(records.ErrInvalid, err)
	}
	_, err = s.save(ctx, c.Digest(), sourceChanges{ACL: map[string]json.RawMessage{object: minimal}}, func(next *metadata.Catalog, expected string) error {
		return s.PublishObjectACL(ctx, next, expected, p, object)
	})
	if errors.Is(err, metadata.ErrInvalidChange) {
		return errors.Join(records.ErrInvalid, err)
	}
	return err
}

func (s *Service) committedAfterError(ctx context.Context) (string, error) {
	if s.current == nil {
		return "", errors.New("missing metadata publication reader")
	}
	recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return s.current(recovery)
}

func invalidChange(err error) error {
	if errors.Is(err, metadata.ErrChangeForbidden) {
		return err
	}
	return fmt.Errorf("%w: %v", metadata.ErrInvalidChange, err)
}

func (s *Service) save(ctx context.Context, expected string, changes sourceChanges, applyACL func(*metadata.Catalog, string) error) (string, error) {
	c := s.Snapshot()
	if c == nil {
		return "", records.ErrUnavailable
	}
	if expected == "" || expected != c.Digest() {
		return "", metadata.ErrRevisionConflict
	}
	if s.directory == "" {
		return "", errors.New("instance metadata directory is not configured")
	}
	disk, err := s.candidate(sourceChanges{})
	if err != nil {
		return "", err
	}
	if disk.Digest() != expected {
		return "", metadata.ErrRevisionConflict
	}
	next, err := s.candidate(changes)
	if err != nil {
		return "", invalidChange(err)
	}
	if next.Digest() == expected {
		// When the digest is unchanged, an earlier accepted receipt cannot
		// establish that this particular administrator operation succeeded.
		if applyACL != nil {
			if err := applyACL(next, expected); err != nil {
				if errors.Is(err, metadata.ErrRevisionConflict) {
					s.activate(nil)
				}
				return "", err
			}
		} else {
			accepted, err := s.current(ctx)
			if err != nil {
				return "", err
			}
			if accepted != expected {
				s.activate(nil)
				return "", metadata.ErrRevisionConflict
			}
		}
		// Older files may redundantly record factory values. Persist only a
		// real source change after the accepted equal-digest operation.
		if err := changes.keepChanged(s.directory); err != nil {
			return "", err
		}
		if len(changes.Objects)+len(changes.ACL) > 0 {
			if err := s.stage(changes, expected, expected, expected); err != nil {
				return "", err
			}
			if err := recoverObjectSave(s.directory, s.stateDir, expected); err != nil {
				s.activate(nil)
				return "", err
			}
		}
		return expected, nil
	}
	if err = s.stage(changes, expected, next.Digest(), expected); err != nil {
		return "", err
	}
	if applyACL != nil {
		err = applyACL(next, expected)
	} else {
		err = s.apply(ctx, next, false, expected)
	}
	if err != nil {
		// SQL commit acknowledgement can be lost. Trust only the accepted database
		// fingerprint when deciding whether to publish a pending set of files.
		accepted, readErr := s.committedAfterError(ctx)
		if readErr != nil {
			s.activate(nil)
			return "", fmt.Errorf("cannot determine publication after save failed (%v): %w", err, readErr)
		}
		// A definite SQL rejection cannot be acknowledged as a successful
		// write, even if a concurrent publisher accepted the same digest.
		if accepted != expected && (errors.Is(err, metadata.ErrRevisionConflict) || errors.Is(err, metadata.ErrInvalidChange) ||
			errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrNotFound) || errors.Is(err, iam.ErrKeyForbidden)) {
			s.activate(nil)
			if cleanupErr := recoverObjectSave(s.directory, s.stateDir, expected); cleanupErr != nil {
				return "", errors.Join(err, cleanupErr)
			}
			fresh, loadErr := s.candidate(sourceChanges{})
			if loadErr == nil && fresh.Digest() == accepted {
				s.activate(fresh)
			}
			return "", err
		}
		if accepted != next.Digest() {
			if accepted != expected {
				s.activate(nil)
			}
			if cleanupErr := recoverObjectSave(s.directory, s.stateDir, accepted); cleanupErr != nil {
				s.activate(nil)
				return "", fmt.Errorf("recover pending publication: %w", cleanupErr)
			}
			return "", err
		}
	}
	if err = recoverObjectSave(s.directory, s.stateDir, next.Digest()); err != nil {
		s.activate(nil)
		return "", err
	}
	s.activate(next)
	return next.Digest(), nil
}

func ClientCommands(forward func(*cobra.Command) error) catalogClientCommands {
	return catalogClientCommands{forward}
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
func (s *Service) viewCommand(cmd *cobra.Command) error {
	view, err := s.View(cmd.Context())
	if err != nil {
		return err
	}
	return json.NewEncoder(cmd.OutOrStdout()).Encode(view)
}
func (s *Service) saveCommand(cmd *cobra.Command, args []string) error {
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
