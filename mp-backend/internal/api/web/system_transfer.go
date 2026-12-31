package web

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func systemTransfer(w http.ResponseWriter, r *http.Request, ctx context.Context, p iam.Principal, publisher transfer.Publisher, store transferRepository, body map[string]any, export bool) {
	repo, ok := store.(transfer.SystemRepository)
	pub, canPublish := publisher.(transfer.SystemPublisher)
	if !ok || !canPublish {
		reject(w, 503, "metadata_unavailable")
		return
	}
	password, _ := body["password"].(string)
	if len(password) < 12 || len(password) > 256 {
		transferReply(w, "import", nil, &records.FieldError{Path: "/password", Code: "system_password"})
		return
	}
	if export {
		if len(body) != 2 || body["mode"] != "full" {
			reject(w, 400, "invalid_import")
			return
		}
		runTransfer(w, ctx, store, p, "export", true, func(ctx context.Context) (any, error) { return repo.ExportSystem(ctx, p, password) })
		return
	}
	pack, _ := body["package"].(map[string]any)
	archive, _ := pack["archive"].(string)
	if len(pack) != 3 || pack["format"] != transfer.SystemFormat || pack["version"] != json.Number("1") || archive == "" {
		reject(w, 400, "invalid_import")
		return
	}
	in := transfer.SystemImport{Package: transfer.SystemPackage{Format: transfer.SystemFormat, Version: 1, Archive: archive}, Password: password}
	for key, value := range body {
		switch key {
		case "password", "package":
		case "mode":
			if value != "full" {
				reject(w, 400, "invalid_import")
				return
			}
		case "choices":
			var err error
			if in.Choices, err = importChoices(value); err != nil {
				reject(w, 400, "invalid_import")
				return
			}
		case "digest":
			in.Digest, _ = value.(string)
			if !validMetadataRevision(in.Digest) {
				reject(w, 400, "invalid_import")
				return
			}
		default:
			reject(w, 400, "invalid_import")
			return
		}
	}
	if strings.HasSuffix(r.URL.Path, "/apply") != (in.Digest != "") {
		reject(w, 400, "invalid_import")
		return
	}
	runTransfer(w, ctx, store, p, "import", in.Digest != "", func(ctx context.Context) (any, error) { return repo.ImportSystem(ctx, p, in, pub) })
}
