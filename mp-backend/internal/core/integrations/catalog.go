package integrations

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

// Catalog is a single principal's discovery projection. It deliberately
// excludes definitions, role assignments, expression programs and endpoints.
type Catalog struct {
	Revision                string
	RecordRead, RecordWrite bool
	Objects                 []Object
	Storage                 map[string][]string
	Actions                 []workflows.Action
	Hooks                   []string
}

type Object struct {
	records.ObjectActions
	Fields        map[string]Field
	Pipeline      string
	Transitions   []pipelines.Action
	Attach        bool
	ReadFeed      bool
	Comment       bool
	Match         bool
	ServiceValues bool
	UniqueKeys    [][]string
}

type Field struct {
	Type, Relation                     string
	Targets                            []string
	Attributes                         []records.AttributeDescription
	Multiple, Compound, Create, Update bool
}

type CatalogRepository interface {
	IntegrationCatalog(context.Context, access.Principal) (Catalog, error)
}
