package presentation

import (
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// PipelineMetric selects visits by their entry instant, independently of
// the current record selection. Charts group by destination stage.
type PipelineMetric struct {
	Operation string `json:"operation"`
	Field     string `json:"field"`
	Pipeline  string `json:"pipeline,omitempty"`
	Stage     string `json:"stage,omitempty"`
	From      string `json:"from,omitempty"`
	To        string `json:"to,omitempty"`
}

func (m PipelineMetric) Valid() bool {
	switch m.Operation {
	case "stage_duration_total", "stage_duration_avg", "transition_count":
	default:
		return false
	}
	if !metadata.ValidResourceKey(m.Field) || len(m.Pipeline) > 128 || len(m.Stage) > 128 {
		return false
	}
	var from *time.Time
	for _, s := range []string{m.From, m.To} {
		if s == "" {
			continue
		}
		if _, ok := records.QueryScalar("datetime", s); !ok {
			return false
		}
		at, err := time.Parse(time.RFC3339Nano, s)
		if err != nil || from != nil && !at.After(*from) {
			return false
		}
		from = &at
	}
	return true
}
