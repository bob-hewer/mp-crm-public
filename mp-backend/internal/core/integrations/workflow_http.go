package integrations

import (
	"context"
	"errors"
	"slices"
	"strings"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/workflows"
)

// WorkflowOrigins is set by the operator. Subscription endpoints never add
// entries to this list or confer permission to make unsigned requests.
type WorkflowOrigins []string

func ParseWorkflowOrigins(value string) (WorkflowOrigins, error) {
	var origins WorkflowOrigins
	if strings.TrimSpace(value) == "" {
		return nil, nil
	}
	for item := range strings.SplitSeq(value, ",") {
		origin := strings.TrimSpace(item)
		if origin == "" || EndpointOrigin(origin) != origin {
			return nil, errors.New("WORKFLOW_HTTP_ORIGINS requires comma-separated public HTTPS origins without a port, path or credentials")
		}
		if !slices.Contains(origins, origin) {
			origins = append(origins, origin)
		}
	}
	return origins, nil
}

func (origins WorkflowOrigins) Allows(origin, address string) bool {
	return origin != "" && slices.Contains(origins, origin) && EndpointOrigin(address) == origin
}

type WorkflowRequestFunc func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error)

type WorkflowRequests struct {
	Origins WorkflowOrigins
	Send    WorkflowRequestFunc
}

func (w WorkflowRequests) Request(ctx context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
	if w.Send == nil || !w.Origins.Allows(p.Origin, p.URL) {
		return workflows.HTTPResponse{}, jobs.ErrPermanent
	}
	return w.Send(ctx, id, p)
}
