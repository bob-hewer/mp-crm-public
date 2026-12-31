package web

import (
	"context"
	"net/http"
	"time"

	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func (rt *Router) transferHistory(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	_, history, ok := rt.transferServices(w, r.Context(), p)
	if !ok {
		return
	}
	query, err := jobQuery(r, "limit", "offset")
	limit, offset, pageErr := jobPagination(query)
	if err != nil || pageErr != nil {
		reject(w, 400, "invalid_import")
		return
	}
	rows, err := history.TransferHistory(r.Context(), p, limit, offset)
	transferReply(w, "", rows, err)
}

func runTransfer(w http.ResponseWriter, ctx context.Context, history transfer.History, p iam.Principal, kind string, track bool, run func(context.Context) (any, error)) {
	if !track {
		result, err := run(ctx)
		transferReply(w, kind, result, err)
		return
	}
	ctx, err := history.BeginTransfer(ctx, p, kind)
	if err != nil {
		transferReply(w, kind, nil, err)
		return
	}
	result, err := run(ctx)
	var total transfer.Totals
	if pack, ok := result.(transfer.Package); ok && err == nil {
		total = transfer.Totals{Objects: len(pack.Objects), Catalogs: len(pack.Catalogs), Records: len(pack.Records)}
	}
	if pack, ok := result.(transfer.SystemPackage); ok && err == nil {
		total = pack.Totals
	}
	// Import success belongs to the publication transaction. A canceled
	// browser request must not prevent recording a rollback or export.
	review, legacy := result.(transfer.Review)
	noWrite := legacy && kind == "legacy" && len(review.Objects)+len(review.Catalogs)+review.Records == 0
	if err != nil || kind == "export" || noWrite {
		_, code := transferProblem(kind, err)
		finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if finishErr := history.FinishTransfer(finish, p, total, code); finishErr != nil {
			reject(w, 503, "metadata_unavailable")
			return
		}
	}
	transferReply(w, kind, result, err)
}
