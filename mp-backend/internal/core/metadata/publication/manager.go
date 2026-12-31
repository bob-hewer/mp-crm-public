package publication

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"reflect"
	"slices"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Pin the role identities across candidate compilation, journal verification and
// delta encoding. A live role created since the last publication is visible here.
type sources struct {
	retirement                    map[string]string
	compiledHash                  string
	database, legacy, sameRelease bool
	generation                    string
	compiler                      metadata.Compiler
	sourceImages
	factory  fs.FS
	instance Instance
	roles    metadata.RoleKeys
}

func (s *Service) sources(ctx context.Context) (sources, error) {
	if s.db.Layers != nil {
		layers, err := s.db.Layers(ctx)
		if err != nil {
			return sources{}, err
		}
		if layers.Factory == nil || layers.Factory.Fingerprint() != s.factory.(metadata.Documents).Fingerprint() {
			return sources{}, metadata.ErrRevisionConflict
		}
		return s.databaseSources(ctx, layers)
	}
	src := sources{compiler: s.compiler, factory: s.factory, instance: s.instance}
	if s.db.RoleKeys != nil {
		roles, err := s.db.RoleKeys(ctx)
		if err != nil {
			return sources{}, fmt.Errorf("load role keys for metadata: %w", err)
		}
		src.roles = roles
	}
	var err error
	src.observed, err = readSources(src.instance, metadata.CollectInstanceFiles)
	if err != nil {
		return sources{}, err
	}
	src.overlay = map[string][]byte{}
	if s.db.SourceFiles != nil {
		src.accepted, src.prior, err = s.db.SourceFiles(ctx)
		if err != nil {
			return sources{}, err
		}
	} else if c := s.Snapshot(); c != nil {
		src.accepted = c.Digest()
		src.prior = c.SourceFiles()
	}
	return src, nil
}

func (s sources) candidate(changes Changes) (*metadata.Catalog, error) {
	return readCandidate(s, func(custom fs.FS) (*metadata.Catalog, error) {
		return s.compiler.LoadPublicationMessages(s.factory, s.view(custom), changes.Objects, changes.ACL, changes.Admin, changes.Files, changes.Roles, s.roles, changes.Messages, changes.Catalogs)
	})
}

func (s sources) normalizeSource() (Changes, error) {
	if !s.database && !s.instance.HasCustom() {
		return Changes{}, nil
	}
	return readCandidate(s, func(custom fs.FS) (Changes, error) {
		objects, policies, err := s.compiler.NormalizeOverridesWithRoleKeys(s.factory, s.view(custom), s.roles)
		return Changes{Objects: objects, ACL: policies}, err
	})
}

// Check the source again after capturing the journal's preimages, before it
// becomes recoverable. This also protects equal-digest file normalization.
func (s sources) verifyObserved() error {
	if s.database && !s.legacy {
		return nil
	}
	now, err := readSources(s.instance, metadata.CollectInstanceFiles)
	if err != nil {
		return err
	}
	if !maps.EqualFunc(now, s.observed, bytes.Equal) {
		return metadata.ErrRevisionConflict
	}
	return nil
}
func (s sources) stage(changes Changes, base, next string) error {
	return s.instance.Stage(changes, base, next, s.verifyObserved)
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
	view := c.ManagerEditView()
	for i := range view.Objects {
		object := &view.Objects[i]
		policy, _ := c.RecordACL(object.Key, nil)
		for j := range object.Fields {
			field := &object.Fields[j]
			field.GrantActions = records.FieldGrantActions(c, policy, object.Key, field.Key)
		}
	}
	return view, nil
}
func (s *Service) recoverPending(ctx context.Context) error {
	if s.db.Layers != nil && s.Snapshot() != nil {
		return nil
	}
	pending, err := s.instance.Pending()
	if err != nil {
		s.activate(nil)
		return err
	}
	if !pending {
		return nil
	}
	committed, err := s.db.Current(ctx)
	if err != nil {
		s.activate(nil)
		return err
	}
	if err = s.instance.Recover(committed); err != nil {
		s.activate(nil)
		return err
	}
	if s.db.Layers != nil {
		// During the initial cutover only the legacy journal has been
		// resolved. The migration must verify those inputs and install the
		// PostgreSQL layers before any catalog can be activated.
		return nil
	}
	if active := s.active.Load(); active == nil || active.Digest() != committed {
		// A previous attempt may have lost the COMMIT reply and withdrawn its
		// cache. A retry can recover without a restart or a second SQL migration.
		// Leave manually edited definitions to explicit operator publication.
		s.activate(nil)
		src, err := s.sources(ctx)
		if err != nil {
			return err
		}
		recovered, err := src.candidate(Changes{})
		if err == nil && recovered.Digest() == committed {
			s.activate(recovered.WithSourceFiles(src.prior))
		}
	}
	return nil
}

// Submit takes complete instance documents for the objects in this explicit save.
// Factory definitions remain immutable. SQL acceptance precedes activation.
func (s *Service) Submit(ctx context.Context, expected string, objects map[string]json.RawMessage) (string, error) {
	return s.submitObjects(ctx, expected, objects, nil)
}

// SubmitAs publishes from the browser using the caller's live authority. The
// private operator command uses Submit under its separate trust boundary.
func (s *Service) SubmitAs(ctx context.Context, p access.Principal, expected string, objects map[string]json.RawMessage, retypes ...metadata.RetypeConfirmation) (string, error) {
	if s.db.PublishObjectDefinitions == nil {
		return "", records.ErrUnavailable
	}
	return s.submitObjects(ctx, expected, objects, func(next *metadata.Catalog, expected string) error {
		return s.db.PublishObjectDefinitions(ctx, next, expected, p, retypes...)
	})
}

// SubmitCatalogAs publishes a standalone list under the live catalogs.update grant.
func (s *Service) SubmitCatalogAs(ctx context.Context, p access.Principal, expected, id string, raw json.RawMessage) (string, error) {
	if s.db.PublishObjectDefinitions == nil {
		return "", records.ErrUnavailable
	}
	return s.submitDefinitions(ctx, expected, nil, map[string]json.RawMessage{id: raw}, func(next *metadata.Catalog, expected string) error {
		return s.db.PublishObjectDefinitions(ctx, next, expected, p)
	})
}

func (s *Service) submitObjects(ctx context.Context, expected string, objects map[string]json.RawMessage, publish func(*metadata.Catalog, string) error) (string, error) {
	return s.submitDefinitions(ctx, expected, objects, nil, publish)
}

func (s *Service) submitDefinitions(ctx context.Context, expected string, objects, catalogs map[string]json.RawMessage, publish func(*metadata.Catalog, string) error) (string, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	// Submit without an authorized publisher is the private operator path.
	src, changes, err := s.prepareObjectChanges(ctx, expected, objects, catalogs, publish != nil)
	if err != nil {
		return "", err
	}
	for id, raw := range catalogs {
		if err := s.Snapshot().ValidateCatalogEdit(id, raw); err != nil {
			return "", err
		}
	}
	return s.save(ctx, src, expected, changes, publish)
}

func (s *Service) prepareObjects(ctx context.Context, expected string, objects map[string]json.RawMessage) (sources, Changes, error) {
	return s.prepareObjectChanges(ctx, expected, objects, nil, true)
}

// Configuration transfer and restore may carry pre-existing text descriptions.
func (s *Service) prepareDefinitions(ctx context.Context, expected string, objects, catalogs map[string]json.RawMessage) (sources, Changes, error) {
	return s.prepareObjectChanges(ctx, expected, objects, catalogs, false)
}

// The caller holds publishLock. Resolve object references against the full
// proposed catalog set, including files that are not on disk yet.
func (s *Service) prepareObjectChanges(ctx context.Context, expected string, objects, catalogs map[string]json.RawMessage, authoring bool) (sources, Changes, error) {
	if err := s.recoverPending(ctx); err != nil {
		return sources{}, Changes{}, err
	}
	if active := s.Snapshot(); active == nil {
		return sources{}, Changes{}, records.ErrUnavailable
	} else if expected == "" || active.Digest() != expected {
		return sources{}, Changes{}, metadata.ErrRevisionConflict
	}
	if len(objects)+len(catalogs) == 0 {
		return sources{}, Changes{}, metadata.ErrInvalidChange
	}
	for id, raw := range catalogs {
		if !metadata.ValidCatalogID(id) || len(raw) == 0 {
			return sources{}, Changes{}, metadata.ErrInvalidChange
		}
	}
	if s.db.Layers == nil && !s.instance.HasCustom() {
		return sources{}, Changes{}, errors.New("instance metadata directory is not configured")
	}
	src, err := s.sources(ctx)
	if err != nil {
		return sources{}, Changes{}, err
	}
	changes := Changes{Catalogs: maps.Clone(catalogs)}
	if len(objects) == 0 {
		// No object overrides or initial grants to derive. The caller still
		// compiles and validates these documents via changedCatalog.
		return src, changes, nil
	}
	if authoring {
		objects, err = s.Snapshot().PreserveWorkflowFields(objects)
		if err == nil {
			err = s.Snapshot().ApplyGeneratedFields(objects, func(object, field string) (bool, error) {
				if s.db.FieldHasValues == nil {
					return false, records.ErrUnavailable
				}
				return s.db.FieldHasValues(ctx, s.Snapshot(), object, field)
			})
		}
		if err != nil {
			return sources{}, Changes{}, invalidChange(err)
		}
	}
	minimal, err := readCandidate(src, func(custom fs.FS) (map[string]json.RawMessage, error) {
		minimal, err := s.Snapshot().ManagerOverrides(s.factory, src.view(custom), objects)
		if err != nil {
			return nil, invalidChange(err)
		}
		return minimal, nil
	})
	if err != nil {
		return sources{}, Changes{}, err
	}
	changes.Objects = minimal
	if changes.Catalogs == nil {
		changes.Catalogs = map[string]json.RawMessage{}
	}
	if err := s.Snapshot().SplitInlineCatalogs(minimal, changes.Catalogs); err != nil {
		return sources{}, Changes{}, invalidChange(err)
	}
	candidate, err := src.candidate(changes)
	if err != nil {
		return sources{}, Changes{}, invalidChange(err)
	}
	active := s.Snapshot()
	var previous *metadata.Catalog
	if authoring {
		previous = active
	}
	candidate, err = src.completeInverses(candidate, previous, &changes)
	if err != nil {
		return sources{}, Changes{}, invalidChange(err)
	}
	newObjects := map[string]bool{}
	for name := range objects {
		if authoring {
			_, _, existed := active.RecordField(name, "description")
			field, _, exists := candidate.RecordField(name, "description")
			if !existed && exists && field.Type != "rich_text" {
				err := metadata.InvalidSetting("reserved_name", nil, metadata.ErrInvalidChange)
				return sources{}, Changes{}, metadata.AtObjectSource(name, metadata.AtSourcePath("/fields/description/type", err))
			}
		}
		if _, exists := active.ObjectACL(name); !exists {
			newObjects[name] = true
		}
	}
	if err := src.seedRoles(candidate, &changes, nil, newObjects, false); err != nil {
		return sources{}, Changes{}, err
	}
	return src, changes, nil
}

// SubmitACL replaces the effective policy of one object under the same lock as
// schema changes. The SQL callback rechecks the administrator and live roles.
func (s *Service) SubmitACL(ctx context.Context, p access.Principal, object, expected string, policy records.ObjectACL) error {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return err
	}
	c := s.Snapshot()
	if c == nil || s.db.PublishObjectACL == nil {
		return records.ErrUnavailable
	}
	if !metadata.ValidObjectKey(object) {
		return records.ErrNotFound
	}
	if expected == "" || expected != c.Digest() {
		return metadata.ErrRevisionConflict
	}
	current, found := c.ObjectACL(object)
	if !found {
		return records.ErrNotFound
	}
	if err := c.PreserveOwnership(object, &policy); err != nil {
		return errors.Join(records.ErrInvalid, err)
	}
	src, err := s.sources(ctx)
	if err != nil {
		return err
	}
	minimal, err := c.ACLOverrideWithRoleKeys(object, policy, src.roles)
	if err != nil {
		return errors.Join(records.ErrInvalid, err)
	}
	// A full replacement must echo General unchanged, including the
	// exceptions in legacy installations. Never infer a removal from omission.
	general := func(policy metadata.ObjectACL) []metadata.RoleGrant {
		return slices.DeleteFunc(metadata.CanonicalACL(policy).Grants, func(g metadata.RoleGrant) bool {
			return g.RoleID != metadata.GeneralRoleID
		})
	}
	if !reflect.DeepEqual(general(current), general(policy)) {
		return records.ErrForbidden
	}
	_, err = s.save(ctx, src, expected, Changes{ACL: map[string]json.RawMessage{object: minimal}}, func(next *metadata.Catalog, expected string) error {
		return s.db.PublishObjectACL(ctx, next, expected, p, object)
	})
	if errors.Is(err, metadata.ErrInvalidChange) {
		return errors.Join(records.ErrInvalid, err)
	}
	return err
}

func (s *Service) committedAfterError(ctx context.Context) (string, error) {
	if s.db.Current == nil {
		return "", errors.New("missing metadata publication reader")
	}
	recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return s.db.Current(recovery)
}

func invalidChange(err error) error {
	if errors.Is(err, metadata.ErrChangeForbidden) {
		return err
	}
	return fmt.Errorf("%w: %w", metadata.ErrInvalidChange, err)
}

func (src sources) changedCatalog(active *metadata.Catalog, changes Changes) (*metadata.Catalog, error) {
	// A matching digest alone would miss source-only edits and new roles.
	_, embedded := src.factory.(interface{ ImmutableMetadata() })
	if embedded && len(changes.ACL) == 1 && changes.count() == 1 && len(src.overlay) == 0 &&
		src.accepted == active.Digest() && maps.EqualFunc(src.prior, src.observed, bytes.Equal) {
		for object, raw := range changes.ACL {
			if next, ok := active.WithObjectACLChange(object, raw, src.roles, src.prior); ok {
				return next, nil
			}
		}
	}
	// A verified generation pins both definition layers. Recompile the base
	// only when an input outside that generation may have changed.
	layers := active.Layers()
	if !src.database || layers == nil || layers.Generation != src.generation || !maps.Equal(src.roles, active.RoleIdentities()) || len(src.overlay) > 0 {
		disk, err := src.candidate(Changes{})
		if err != nil {
			return nil, err
		}
		if disk.Digest() != active.Digest() {
			return nil, metadata.ErrRevisionConflict
		}
	} else if active.Digest() != src.accepted {
		return nil, metadata.ErrRevisionConflict
	}
	next, err := src.candidate(changes)
	if err != nil {
		return nil, invalidChange(err)
	}
	return next, nil
}

func (s *Service) save(ctx context.Context, src sources, expected string, changes Changes, publishAuthorized func(*metadata.Catalog, string) error) (string, error) {
	c := s.Snapshot()
	if c == nil {
		return "", records.ErrUnavailable
	}
	if expected == "" || expected != c.Digest() {
		return "", metadata.ErrRevisionConflict
	}
	if s.db.Layers == nil && !s.instance.HasCustom() {
		return "", errors.New("instance metadata directory is not configured")
	}
	next, err := src.changedCatalog(c, changes)
	if err != nil {
		return "", err
	}
	files, err := src.versionChanges(&changes)
	if err != nil {
		return "", err
	}
	next = src.acceptedCatalog(next, files)
	if next.Digest() == expected {
		// When the digest is unchanged, an earlier accepted receipt cannot
		// establish that this particular administrator operation succeeded.
		if publishAuthorized != nil {
			if err := publishAuthorized(next, expected); err != nil {
				if errors.Is(err, metadata.ErrRevisionConflict) {
					s.activate(nil)
				}
				return "", err
			}
		} else if changes.count() > 0 && s.db.SourceFiles != nil {
			if err = s.db.Apply(ctx, next, false, expected); err != nil {
				return "", err
			}
		} else {
			accepted, err := s.db.Current(ctx)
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
		if !src.database && changes.count() > 0 {
			if err := src.stage(changes, expected, expected); err != nil {
				return "", err
			}
			if err := s.recoverFiles(expected); err != nil {
				s.activate(nil)
				return "", err
			}
		}
		s.activate(next)
		return expected, nil
	}
	if !src.database {
		err = src.stage(changes, expected, next.Digest())
	}
	if err != nil {
		return "", err
	}
	if publishAuthorized != nil {
		err = publishAuthorized(next, expected)
	} else {
		err = s.db.Apply(ctx, next, false, expected)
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
			errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrNotFound) || errors.Is(err, access.ErrForbidden)) {
			s.activate(nil)
			if cleanupErr := s.recoverFiles(expected); cleanupErr != nil {
				return "", errors.Join(err, cleanupErr)
			}
			fresh, loadErr := src.candidate(Changes{})
			if loadErr == nil && fresh.Digest() == accepted {
				s.activate(fresh)
			}
			return "", err
		}
		if accepted != next.Digest() {
			if accepted != expected {
				s.activate(nil)
			}
			if cleanupErr := s.recoverFiles(accepted); cleanupErr != nil {
				s.activate(nil)
				return "", fmt.Errorf("recover pending publication: %w", cleanupErr)
			}
			return "", err
		}
	}
	if err = s.recoverFiles(next.Digest()); err != nil {
		s.activate(nil)
		return "", err
	}
	s.activate(next)
	return next.Digest(), nil
}
