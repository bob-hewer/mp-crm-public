package transfer

import (
	"context"
	"time"

	"mpcrm/internal/core/access"
)

// Totals are independent of the current catalog and record permissions.
// No names, identifiers from the package or validation details are retained.
type Totals struct {
	Objects  int `json:"objects"`
	Catalogs int `json:"catalogs"`
	Records  int `json:"records"`
	Warnings int `json:"warnings"`
}

type Operation struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	State      string     `json:"state"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Error      string     `json:"error,omitempty"`
	Totals
}

// BeginTransfer associates the request with its durable receipt. The import
// transaction accepts that receipt along with the data. FinishTransfer covers
// exports, failures and a selection that did not require a write.
type History interface {
	BeginTransfer(context.Context, access.Principal, string) (context.Context, error)
	FinishTransfer(context.Context, access.Principal, Totals, string) error
	TransferHistory(context.Context, access.Principal, int, int) ([]Operation, error)
}
