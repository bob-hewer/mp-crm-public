package tasks

import (
	"encoding/base32"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

var layoutObjectCodec = base32.StdEncoding.WithPadding(base32.NoPadding)

// LayoutKey produces a renderer key, never a list of private IDs embedded
// in the task's shared layout. The HTTP contract permits ASCII letters and
// digits only. Base32 keeps every valid CRM object key below 128 characters.
func LayoutKey(variant, scope string) string {
	switch {
	case scope == "inbox":
		return variant + "Inbox"
	case strings.HasPrefix(scope, "list:") && records.ValidID(scope[5:]):
		return variant + "List" + strings.ReplaceAll(scope[5:], "-", "")
	case strings.HasPrefix(scope, "crm:") && len(scope[4:]) <= 63 && metadata.ValidObjectKey(scope[4:]):
		return variant + "Crm" + layoutObjectCodec.EncodeToString([]byte(scope[4:]))
	}
	return ""
}

// LayoutTarget identifies any extra read check required before returning a
// named template. Arbitrary renderer keys keep the ordinary layout contract.
func LayoutTarget(key string) records.Ref {
	for _, variant := range []string{"compact", "detail"} {
		if id, ok := strings.CutPrefix(key, variant+"List"); ok && len(id) == 32 {
			full := id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
			if records.ValidID(full) {
				return records.Ref{Object: "TaskList", ID: full}
			}
		}
		if encoded, ok := strings.CutPrefix(key, variant+"Crm"); ok {
			if data, err := layoutObjectCodec.DecodeString(encoded); err == nil && metadata.ValidObjectKey(string(data)) {
				return records.Ref{Object: string(data)}
			}
		}
	}
	return records.Ref{}
}
