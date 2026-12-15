package jobs

import (
	"context"
	"encoding/json"
	"time"
)

// A purpose group owns its schedule and work pool. An empty cron selects
// immediate dispatch. Increasing the number of queues adds processing capacity.
type GroupSettings struct {
	ID       string `json:"id"`
	Cron     string `json:"cron"`
	Timezone string `json:"timezone"`
	Enabled  bool   `json:"enabled"`
}
type Group struct {
	GroupSettings
	NextRun *time.Time `json:"nextRun"`
	Queues  int        `json:"queues"`
}
type Queue struct {
	ID    string `json:"id"`
	Group string `json:"group"`
	JobID string `json:"jobId,omitempty"`
}
type Stats struct {
	Group            string     `json:"group"`
	Queued           int64      `json:"queued"`
	Running          int64      `json:"running"`
	Succeeded        int64      `json:"succeeded"`
	Failed           int64      `json:"failed"`
	Canceled         int64      `json:"canceled"`
	OldestQueuedAt   *time.Time `json:"oldestQueuedAt,omitempty"`
	OldestAgeSeconds int64      `json:"oldestAgeSeconds"`
}
type Filter struct {
	Group, State  string
	Limit, Offset int
}
type Schedule struct {
	ID        string          `json:"id"`
	Group     string          `json:"group"`
	Kind      string          `json:"kind"`
	SubjectID string          `json:"subjectId"`
	Cron      string          `json:"cron"`
	Timezone  string          `json:"timezone"`
	Enabled   bool            `json:"enabled"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	NextRun   *time.Time      `json:"nextRun,omitempty"`
}
type ResultPage struct {
	Number int64           `json:"number"`
	Data   json.RawMessage `json:"data"`
}
type Administration interface {
	Groups(context.Context) ([]Group, error)
	SetGroup(context.Context, GroupSettings) error
	Queues(context.Context) ([]Queue, error)
	AddQueue(context.Context, string) (Queue, error)
	Statistics(context.Context) ([]Stats, error)
	ListJobs(context.Context, Filter) ([]Job, error)
	Schedules(context.Context) ([]Schedule, error)
	LockOwnedExportSchedule(context.Context, string) (Schedule, error)
	SaveSchedule(context.Context, Schedule) (Schedule, error)
	DeleteSchedule(context.Context, string) error
}
