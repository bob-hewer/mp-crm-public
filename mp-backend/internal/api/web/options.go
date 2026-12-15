package web

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type optionFieldChecker interface {
	CheckOptionField(context.Context, iam.Principal, records.OptionRequest) (string, error)
}
type optionPublisher interface {
	CreateOption(context.Context, iam.Principal, string, records.OptionRequest) (records.CreatedOption, error)
}

type createOptionRequest records.OptionRequest

func (in *createOptionRequest) UnmarshalJSON(raw []byte) error {
	body, err := jsonutil.ParseObject(raw)
	field, _ := body["field"].(string)
	if err != nil || field == "" {
		return records.ErrInvalid
	}
	delete(body, "field")
	var card createTagRequest
	if card.decode(body) != nil || utf8.RuneCountInString(strings.TrimSpace(card.label)) > fieldtypes.MaxOptionLabel || strings.ContainsRune(card.label, 0) {
		return records.ErrInvalid
	}
	in.Source, in.Field, in.Label, in.Locale = card.source, field, card.label, card.locale
	return nil
}

func (rt *Router) browserOptions(w http.ResponseWriter, r *http.Request, p iam.Principal) {
	publisher, ok := rt.metadataProvider.(optionPublisher)
	if rt.records == nil || !ok {
		reject(w, 503, "records_unavailable")
		return
	}
	checker, ok := rt.records.Repository.(optionFieldChecker)
	if !ok {
		reject(w, 503, "records_unavailable")
		return
	}
	if r.URL.RawQuery != "" || len(r.Header.Values("Idempotency-Key")) != 0 {
		reject(w, 400, "invalid_option")
		return
	}
	var input createOptionRequest
	if !decodeBody(w, r, &input, "invalid_option") {
		return
	}
	ctx := r.Context()
	source, err := rt.optionSource(ctx, p, input.Source)
	input.Source = source
	var base string
	var result records.CreatedOption
	if err == nil {
		base, err = checker.CheckOptionField(ctx, p, records.OptionRequest(input))
	}
	if err == nil {
		result, err = publisher.CreateOption(ctx, p, base, records.OptionRequest(input))
	}
	switch {
	case err == nil:
		reply(w, 200, result)
	case errors.Is(err, iam.ErrInvalidCredential):
		iamError(w, err)
	case errors.Is(err, access.ErrForbidden):
		reject(w, 403, "record_forbidden")
	case errors.Is(err, metadata.ErrRevisionConflict), errors.Is(err, metadata.ErrChangeForbidden), errors.Is(err, metadata.ErrInvalidChange):
		metadataError(w, err, nil)
	default:
		problem := recordhttp.Failure(err)
		reject(w, problem.Status, strings.ToLower(problem.Code))
	}
}
