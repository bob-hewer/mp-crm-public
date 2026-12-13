package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"mpcrm/internal/adapters/outbound"
	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/api"
	"mpcrm/internal/cli/metadatacmd"
	"mpcrm/internal/config"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/diagnostic"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/resources"
)

// Called only after taking the instance lock. A command client never loads
// credentials or opens a database connection.
func openApplication(ctx context.Context) (*App, error) {
	cfg, err := config.Load("")
	if err != nil {
		return nil, fmt.Errorf("load server configuration: %w", err)
	}
	startup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	db, err := postgres.Open(startup, cfg.Postgres)
	if err != nil {
		return nil, err
	}
	cache, err := redis.Open(startup, cfg.Redis)
	if err != nil {
		return nil, errors.Join(err, db.Close())
	}
	stateDir, err := installationStateDir()
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	sourceDir := cfg.MetadataDir
	if sourceDir == "" {
		// A standalone installation also needs a durable home for materialized roles.
		sourceDir = filepath.Join(stateDir, "custom", "metadata")
		if err := os.MkdirAll(sourceDir, 0700); err != nil {
			return nil, errors.Join(err, cache.Close(), db.Close())
		}
	}
	catalog := databaseCatalogService(sourceDir, filepath.Join(stateDir, "metadata"), db)
	// Database discovery and DDL have a separate budget from connection probes.
	migration, stopMigration := context.WithTimeout(ctx, 90*time.Second)
	defer stopMigration()
	if err = catalog.Publish(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("initialize CRM metadata: %w", err), cache.Close(), db.Close())
	}
	storageState := filepath.Join(stateDir, "filestore")
	key, err := storage.CredentialKey(storageState)
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	hookKey, err := storage.CredentialKey(filepath.Join(stateDir, "webhooks"))
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	localRoot := cfg.StorageDir
	if localRoot == "" {
		localRoot = filepath.Join(stateDir, "storage-data")
	}
	local := storageadapter.NewLocal(localRoot, storageState, key)
	adapters := storage.NewAdapters(local, storageadapter.S3{}, storageadapter.WebDAV{}, &storageadapter.GoogleDrive{}, storageadapter.YandexDisk{})
	queue, err := db.OpenJobs(migration)
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	if err := queue.EnsureTrashRetention(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("schedule trash retention: %w", err), cache.Close(), db.Close())
	}
	if err = queue.EnsureRecordMaintenance(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("schedule record maintenance: %w", err), cache.Close(), db.Close())
	}
	if err = queue.EnsureUploadCleanup(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("schedule upload cleanup: %w", err), cache.Close(), db.Close())
	}
	if err = queue.EnsureAttachmentPlacement(migration); err != nil {
		return nil, errors.Join(fmt.Errorf("schedule attachment placement: %w", err), cache.Close(), db.Close())
	}
	storageRepo, err := db.OpenFileStore(migration, key, adapters)
	if err != nil {
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	// A missing disk cannot prevent cloud writes or recovery on another destination.
	if err := local.InitializeLocalVolume(); err != nil {
		log.Print("file storage: local data volume unavailable or not recognized")
	}
	files := storage.NewService(storageRepo, adapters, nil).WithUploadLimit(cfg.MaxUploadBytes)
	sessions, stopSessions := openSessions(ctx, db, cache, cfg, filepath.Join(stateDir, "sessions"))
	// Controllers using the same database endpoint share drafts across restarts.
	// No credentials or per-process session cache generation belong to this key.
	namespace := fmt.Sprintf("%s:%d/%s", cfg.Postgres.Host, cfg.Postgres.Port, cfg.Postgres.Database)
	draftStore := cache.NewDraftStore(namespace)
	store := db.Records(catalog.Snapshot).WithRolePublication(catalog.PublishPendingRoles).WithDraftExpiry(draftStore.DraftExpiry)
	hooks, err := integrations.NewOutbound(store, hookKey, outbound.NewClient().Post)
	if err != nil {
		stopSessions()
		return nil, errors.Join(err, cache.Close(), db.Close())
	}
	store = store.WithWorkflowTransport(hooks)
	adminJobs, handlers := jobServices(queue, store, catalog.Snapshot, store.FileRepair(files))
	handlers.Register(integrations.OutboundGroup, integrations.OutboundKind, hooks.Run, nil)
	handlers.Register(bulk.Group, postgres.UploadCleanupKind, store.UploadCleanup(files), nil)
	handlers.Register(bulk.Group, postgres.AttachmentPlacementKind, store.PlaceAttachments(files), nil)
	catalog.RegisterSchemaPlans(handlers)
	handlers.Register(bulk.Group, postgres.ReservationCleanupKind, store.RunReservationCleanup, nil)
	handlers.Register(bulk.Group, postgres.ReplayCleanupKind, store.RunReplayCleanup, nil)
	registerPush(handlers, store, cfg.HTTPTrustedOrigin)
	handlers.RegisterRecovery(workflows.Group, workflows.JobKind, store.RunWorkflow)
	handlers.RegisterRecovery(workflows.Group, workflows.ScheduleKind, store.RunOccurrence)
	handlers.RegisterRecovery(workflows.Group, postgres.TaskJobKind, store.RunTaskJob)
	var web *api.Server
	if cfg.HTTPEnabled {
		accounts := db.Accounts().WithLoginLimits(cfg.LoginLimits)
		accounts = accounts.WithPreferenceCache(cache.NewPreferenceCache(namespace))
		data := recordAPI{repository: store, drafts: drafts.NewService(draftStore, store), keys: accounts, snapshot: catalog.Snapshot}
		providers := webProviders(accounts, sessions, catalog, store)
		providers.Webhooks = hooks
		providers.Jobs = adminJobs
		providers.StorageFolders = adapters
		providers.Storage = storageRepo.WithCatalog(catalog.Snapshot)
		data.storage = fileAPI(files, store)
		web, err = openHTTP(cfg, sessions, providers, data)
		if err != nil {
			stopSessions()
			return nil, errors.Join(fmt.Errorf("listen for HTTP: %w", err), cache.Close(), db.Close())
		}
	}

	jobCtx, stopJobs := context.WithCancel(ctx)
	jobsDone := make(chan struct{})
	runner := jobs.NewRunner(queue, handlers, db.BackgroundSlots())
	go func() {
		defer close(jobsDone)
		var workers sync.WaitGroup
		workers.Go(func() { runner.Run(jobCtx) })
		workers.Go(func() { files.MonitorWarnings(jobCtx) })
		workers.Wait()
	}()
	app := New([]CommandProvider{diagnostic.Service{}, db, cache, metadatacmd.Operator{Publisher: catalog}, jobsOperator{queues: queue}, storageOperator{files: files}, loginOperator{reset: db.Accounts().ResetLoginIPAsOperator}}, func(ctx context.Context) error {
		// In web mode, drain the HTTP handlers before releasing their clients.
		var webErr error
		if web != nil {
			webErr = errors.Join(web.Shutdown(ctx), web.Err())
		}
		stopJobs()
		// A diagnostic writer can stall. Respect the daemon shutdown budget.
		var jobErr error
		select {
		case <-jobsDone:
		case <-ctx.Done():
			jobErr = ctx.Err()
		}
		stopSessions()
		return errors.Join(webErr, jobErr, cache.Close(), db.Close())
	})
	if web != nil {
		go func() {
			<-web.Done()
			if web.Err() != nil {
				app.requestShutdown()
			}
		}()
	}
	return app, nil
}

func databaseCatalogService(directory, state string, db *postgres.Service) *publication.Service {
	return publication.New(resources.Factory(), instance.NewFiles(directory, state), publication.Acceptance{
		SchemaPlans:              db,
		Purge:                    db.PurgeCatalogMember,
		Apply:                    db.PublishCatalogExpected,
		RoleKeys:                 db.RoleKeys,
		PendingRoleKeys:          db.PendingRoleKeys,
		Current:                  db.CatalogPublication,
		SourceFiles:              db.CatalogSourceFiles,
		LegacyACL:                db.LegacyRecordACL,
		PublishObjectACL:         db.PublishObjectACL,
		PublishRoleDefinition:    db.PublishRoleDefinition,
		PublishObjectDefinitions: db.PublishObjectDefinitions,
		PublishImport:            db.PublishImport,
		PublishSheetImport:       db.PublishSheetImport,
	}, db.PrepareRecordModel)
}

// Keep session recovery running until all web requests have drained.
func openSessions(parent context.Context, db *postgres.Service, cache *redis.Service, cfg config.Config, dir string) (*iam.SessionManager, func()) {
	repo := db.SessionRepository()
	manager := iam.NewSessionManager(repo, cache.NewSessionCache(), cfg.SessionTTL, cfg.SessionSlidingExpiration)
	manager.Suspend()
	service := &monitoredSessions{manager, &sessionWitness{dir: dir}, repo}
	manager.SetIntegrityHandler(service.Fault)
	ctx, cancel := context.WithCancel(parent)
	done, attempted := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); service.run(ctx, attempted) }()
	select {
	case <-attempted:
	case <-ctx.Done():
	}
	return manager, func() { cancel(); <-done }
}
