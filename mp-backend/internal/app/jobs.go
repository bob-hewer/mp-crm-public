package app

import (
	"context"
	"encoding/json"

	"mpcrm/internal/api/web"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/postgres"
)

func jobServices(queue *postgres.JobRepository, store *postgres.RecordRepository, snapshot func() *metadata.Catalog, repair jobs.Handler) (web.JobServices, *jobs.Registry) {
	batch := bulk.New(store)
	handlers := jobs.NewRegistry()
	if repair != nil {
		handlers.RegisterRecovery("storage", storage.RepairKind, repair)
	}
	batch.RegisterImport(handlers)
	handlers.Register(integrations.OutboundGroup, integrations.OutgoingKind, store.RunOutgoing, nil)
	handlers.RegisterRecovery(integrations.OutboundGroup, integrations.OutgoingOccurrenceKind, store.RunOutgoingOccurrence)
	handlers.Register(bulk.Group, postgres.TrashRetentionKind, store.RunTrashRetention, nil)
	handlers.Register(bulk.Group, postgres.BatchJobKind, store.RunRecordBatch, nil)
	handlers.Register(bulk.Group, bulk.ExportKind, batch.Export, func(ctx context.Context, subject string, payload json.RawMessage) error {
		return batch.Authorize(ctx, access.Principal{SubjectID: subject}, bulk.ExportKind, payload)
	})
	adminJobs := web.JobServices{Repository: queue.WithCatalog(snapshot), Bulk: batch, ValidateSchedule: handlers.ValidateSchedule}
	return adminJobs, handlers
}
