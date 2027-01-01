package transfer

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

const (
	SystemFormat   = "mpcrm.system"
	SystemMaxBytes = 300 << 20
)

// Unlike configuration packages, complete installations always travel as a
// single authenticated ciphertext. Neither credentials nor counts belong to
// the cleartext envelope. Totals only feed the local operation receipt.
type SystemPackage struct {
	Format  string `json:"format"`
	Version int    `json:"version"`
	Archive string `json:"archive"`
	Totals  Totals `json:"-"`
}

type SystemImport struct {
	Package  SystemPackage `json:"package"`
	Password string        `json:"password"`
	Choices  Choices       `json:"choices,omitempty"`
	Digest   string        `json:"digest,omitempty"`
}

type SystemPublisher interface {
	WithSystemPublication(context.Context, func(*metadata.Catalog) (*metadata.Catalog, error)) error
}

type SystemRepository interface {
	ExportSystem(context.Context, access.Principal, string) (SystemPackage, error)
	ImportSystem(context.Context, access.Principal, SystemImport, SystemPublisher) (NativeReview, error)
}
