package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/internal/utils/statefile"
)

// Installation settings belong to the daemon, never the calling CLI process.
type installation struct {
	app                  *App
	cfg                  config.Config
	dir                  string
	settings             *config.Settings
	reportCreationChange func(metadata.CreationChange)
}

type installed struct {
	catalog  *publication.Service
	local    *storageadapter.Local
	adapters *storage.Adapters
	queue    *postgres.JobRepository
	files    *storagepg.FileStore
	hookKey  []byte
	identity string
}

func (i installation) marker() string { return filepath.Join(i.dir, "metadata", "maintenance") }

func (i installation) paused() (bool, error) {
	_, err := os.Lstat(i.marker())
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func (i installation) pause(hold bool) error {
	dir := filepath.Dir(i.marker())
	if hold {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		return statefile.CreateMarker(dir, "maintenance", "manual")
	}
	if err := os.Remove(i.marker()); err != nil {
		return err
	}
	return statefile.SyncDir(dir)
}

func (i installation) identity() (string, error) {
	data, err := os.ReadFile(filepath.Join(i.dir, "sessions", "identity"))
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(data))
	if !identityPattern.MatchString(id) {
		return "", errors.New("invalid session installation identity")
	}
	return id, nil
}

func (i installation) clear(ctx context.Context) (redis.CacheClearResult, error) {
	id, err := i.identity()
	if err != nil {
		return redis.CacheClearResult{}, errors.New("cannot identify this installation's cache")
	}
	cache, err := redis.Open(ctx, i.cfg.Redis)
	if err != nil {
		return redis.CacheClearResult{}, redis.ErrUnavailable
	}
	result, err := cache.ClearCache(ctx, id)
	return result, errors.Join(err, cache.Close())
}

func (i installation) needed(ctx context.Context) (bool, error) {
	check, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	db, err := postgres.Open(check, i.cfg.Postgres)
	if err != nil {
		return false, postgres.CommandFailure(err)
	}
	defer db.Close()
	_, err = i.prepare(check, db, false)
	if requiresMigration(err) {
		return true, nil
	}
	return false, err
}

func requiresMigration(err error) bool {
	return errors.Is(err, publication.ErrMigrationRequired) || errors.Is(err, postgres.ErrServiceMigrationRequired)
}

func (i installation) migrate(ctx context.Context, output io.Writer) error {
	i.reportCreationChange = func(change metadata.CreationChange) {
		fmt.Fprintf(output, "Review %s.%s: %s now follow the field creation switch. Target settings and permissions still apply.\n", change.Object, change.Field, strings.Join(change.Targets, ", "))
	}
	migration, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	db, err := postgres.Open(migration, i.cfg.Postgres)
	if err != nil {
		return postgres.CommandFailure(err)
	}
	defer db.Close()
	if _, err = i.prepare(migration, db, true); err != nil {
		return err
	}
	// Do not acknowledge a partly installed schema, including an incomplete
	// publication journal or missing schedules left by a previous interrupted run.
	ready, err := i.loadStores(migration, db, false, nil)
	if err != nil {
		return err
	}
	layers := ready.catalog.Snapshot().Layers()
	if len(layers.Legacy) > 0 {
		files := instance.NewFiles(i.legacyDirectory(), filepath.Join(i.dir, "metadata"))
		if err := db.FinishCatalogMigration(migration, layers.Generation, files.Retire); err != nil {
			return installError("retire verified legacy metadata", err)
		}
	}
	return nil
}

// Diagnostics crossing the operator socket name the failed stage. Driver
// details and data-dependent errors stay out of structured status replies.
func installError(stage string, err error) error {
	if requiresMigration(err) {
		return err
	}
	log.Printf("Installation check failed (%s): %v", stage, err)
	return &cli.CommandError{Code: "INSTALLATION_FAILED", Message: "Failed to " + stage + ". Check server logs and the installation data.", ExitCode: 1}
}

// apply is true only for the explicit migrate command. Ordinary startup and
// migrate status both use the same set of read-only compatibility checks.
func (i installation) prepare(ctx context.Context, db *postgres.Service, apply bool, cache ...*redis.Service) (*installed, error) {
	var client *redis.Service
	if len(cache) > 0 {
		client = cache[0]
	}
	ready, err := i.loadStores(ctx, db, apply, client)
	if err == nil && !apply && len(ready.catalog.Snapshot().Layers().Legacy) > 0 {
		return nil, fmt.Errorf("%w: finish metadata migration", publication.ErrMigrationRequired)
	}
	return ready, err
}

func (i installation) legacyDirectory() string {
	if i.cfg.MetadataDir != "" {
		return i.cfg.MetadataDir
	}
	return filepath.Join(i.dir, "custom", "metadata")
}

func (i installation) loadStores(ctx context.Context, db *postgres.Service, apply bool, cache *redis.Service) (*installed, error) {
	db.ConfigureKanban(i.cfg.Kanban)
	source := i.legacyDirectory()
	metadataDir := filepath.Join(i.dir, "metadata")
	hops, err := db.ExpressionMaxHops(ctx, i.cfg.ExpressionMaxHops)
	if err != nil {
		return nil, installError("read stored expression paths", err)
	}
	catalog := databaseCatalogService(source, metadataDir, db)
	catalog.ConfigureExpressionDepth(hops)
	keyReader := storage.ReadCredentialKey
	if !apply {
		if cache != nil {
			if id, err := i.identity(); err == nil {
				catalog.UseCache(cache.NewCatalogCache(id))
			}
		}
		if err := catalog.LoadAccepted(ctx); err != nil {
			return nil, installError("verify CRM metadata and record schema", err)
		}
	} else {
		// Generate both keys before the first publication. A retry against
		// established data must never silently replace a lost encryption key.
		first, err := instance.NewFiles(source, metadataDir).NeedsInstall()
		if err != nil {
			return nil, installError("check the installation marker", err)
		}
		if first {
			current, err := db.CatalogPublication(ctx)
			if err != nil {
				return nil, installError("check the current publication", err)
			}
			if current == "" {
				keyReader = storage.CredentialKey
			}
		}
	}
	storageState := filepath.Join(i.dir, "filestore")
	key, err := keyReader(storageState)
	if err != nil {
		return nil, installError("read the private file storage key", err)
	}
	hookKey, err := keyReader(filepath.Join(i.dir, "webhooks"))
	if err != nil {
		return nil, installError("read the private webhook key", err)
	}
	if apply {
		if _, err := catalog.PublishWithReview(ctx, i.reportCreationChange); err != nil {
			return nil, installError("publish CRM metadata and record schema", err)
		}
	}
	localRoot := i.cfg.StorageDir
	if localRoot == "" {
		localRoot = filepath.Join(i.dir, "storage-data")
	}
	local := storageadapter.NewLocal(localRoot, storageState, key)
	adapters := storage.NewAdapters(local, storageadapter.S3{}, storageadapter.WebDAV{}, &storageadapter.GoogleDrive{OAuth: i.settings.OAuth}, storageadapter.YandexDisk{OAuth: i.settings.OAuth})
	loadJobs, loadFiles := db.LoadJobs, db.LoadFileStore
	if apply {
		loadJobs, loadFiles = db.OpenJobs, db.OpenFileStore
	}
	queue, err := loadJobs(ctx)
	if err != nil {
		return nil, installError("check the background job schema", err)
	}
	if apply {
		for _, schedule := range []struct {
			name   string
			ensure func(context.Context) error
		}{
			{"trash retention", queue.EnsureTrashRetention},
			{"record maintenance", queue.EnsureRecordMaintenance},
			{"upload cleanup", queue.EnsureUploadCleanup},
			{"attachment placement", queue.EnsureAttachmentPlacement},
		} {
			if err = schedule.ensure(ctx); err != nil {
				return nil, installError("schedule "+schedule.name, err)
			}
		}
	}
	files, err := loadFiles(ctx, key, adapters)
	if err != nil {
		return nil, installError("check file storage assignments and schema", err)
	}
	if apply {
		witness := sessionWitness{dir: filepath.Join(i.dir, "sessions")}
		if err = witness.bind(ctx, db.SessionRepository()); err != nil {
			return nil, installError("initialize session storage", err)
		}
	}
	id, err := i.identity()
	if !apply && errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("%w: session identity", postgres.ErrServiceMigrationRequired)
	}
	if err != nil {
		return nil, installError("verify session installation identity", err)
	}
	return &installed{catalog: catalog, local: local, adapters: adapters, queue: queue, files: files, hookKey: hookKey, identity: id}, nil
}
