// Package transfer adapts older configuration exports to the current
// definition publisher and record import commands. It never restores SQL.
package transfer

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// These are the v1 writer's bounds, including the manifest.
const (
	MaxCompressed = 128 << 20
	maxExpanded   = 512 << 20
	maxMembers    = 10000
)

type Archive struct {
	sections map[string][]byte
	hints    map[string]string
	checksum [sha256.Size]byte
	tags     legacyTags
}

var hint = regexp.MustCompile("^(user:(administrator|system)|role:[a-zA-Z0-9_-]{1,63})$")

func Decode(data []byte) (*Archive, error) {
	if len(data) > MaxCompressed {
		return nil, records.ErrInvalid
	}
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(reader.File) < 2 || len(reader.File) > maxMembers {
		return nil, records.ErrInvalid
	}
	files := map[string]*zip.File{}
	left := uint64(maxExpanded)
	for _, file := range reader.File {
		if !file.Mode().IsRegular() || files[file.Name] != nil || file.UncompressedSize64 > left {
			return nil, records.ErrInvalid
		}
		left -= file.UncompressedSize64
		files[file.Name] = file
	}
	raw, err := readMember(files["manifest.json"])
	if err != nil {
		return nil, err
	}
	manifest, err := jsonutil.ParseObject(raw)
	if err != nil || manifest["format"] != "MP_CRM" || manifest["version"] != json.Number("1") {
		return nil, records.ErrInvalid
	}
	ids := map[string]string{}
	if raw, present := manifest["identityHints"]; present {
		hints, ok := raw.(map[string]any)
		if !ok {
			return nil, records.ErrInvalid
		}
		for id, item := range hints {
			name, _ := item.(string)
			ids[id] = name
			if !records.ValidID(id) || !hint.MatchString(name) {
				return nil, records.ErrInvalid
			}
		}
	}
	entries, _ := manifest["entries"].([]any)
	if len(entries) != len(files)-1 {
		return nil, records.ErrInvalid
	}
	archive := &Archive{sections: map[string][]byte{}, checksum: sha256.Sum256(data), hints: ids}
	for i, item := range entries {
		entry, _ := item.(map[string]any)
		path := fmt.Sprintf("sections/%d", i)
		key, _ := entry["key"].(string)
		if _, exists := archive.sections[key]; exists || key == "" || len(key) > 1024 || entry["path"] != path {
			return nil, records.ErrInvalid
		}
		payload, err := readMember(files[path])
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(payload)
		if entry["sha256"] != hex.EncodeToString(sum[:]) {
			return nil, records.ErrInvalid
		}
		archive.sections[key] = payload
	}
	archive.omitLegacyTags()
	return archive, nil
}

func readMember(file *zip.File) ([]byte, error) {
	if file == nil {
		return nil, records.ErrInvalid
	}
	r, err := file.Open()
	if err != nil {
		return nil, records.ErrInvalid
	}
	defer r.Close()
	part, err := io.ReadAll(io.LimitReader(r, int64(file.UncompressedSize64)+1))
	if err != nil || uint64(len(part)) != file.UncompressedSize64 {
		return nil, records.ErrInvalid
	}
	return part, nil
}

type Review struct {
	WarningDetails []WarningDetail `json:"warningDetails,omitempty"`
	Warnings       []string        `json:"warnings,omitempty"`
	Digest         string          `json:"digest"`
	Revision       string          `json:"revision"`
	Selected       []string        `json:"selected"`
	Unsupported    []string        `json:"unsupported"`
	Objects        []string        `json:"objects"`
	Catalogs       []string        `json:"catalogs,omitempty"`
	Records        int             `json:"records"`
}

func supported(key string) bool {
	kind, name, _ := strings.Cut(key, ":")
	if kind != "entity" && kind != "records" || !metadata.ValidObjectKey(name) || legacyTagObject(name) {
		return false
	}
	// A v1 account or task has its own lifecycle, private grants and
	// supplementary tables. Importing just its data row would lose them.
	switch name {
	case "User", "Role", "Group", "Task", "TaskList", "TaskBoard", "TaskFolder", "TaskType", "PlanningResource", "ResourceSection", "ResourceWorkingHours", "Booking", "Occupancy":
		return false
	}
	return true
}

type Selection struct {
	Restore      bool
	Keys         []string
	Replacements map[string]string
}

// An explicit subset is required to proceed when an archive contains
// sections with no compatible importer. The digest covers that choice.
func (a *Archive) Select(current *metadata.Catalog, actor string, choice Selection, confirm string) (Review, map[string][]byte, error) {
	var out Review
	if current == nil {
		return out, nil, records.ErrUnavailable
	}
	out.Revision = current.Digest()
	out.Unsupported = []string{}
	out.Selected = []string{}
	out.Objects = []string{}
	if choice.Restore && (!a.RestoreAvailable() || len(choice.Keys) > 0 || len(choice.Replacements) > 0) {
		return out, nil, records.ErrInvalid
	}
	explicit := map[string]bool{}
	for _, k := range choice.Keys {
		if _, exists := a.sections[k]; !exists || explicit[k] || !supported(k) {
			return out, nil, records.ErrInvalid
		}
		explicit[k] = true
	}
	selected := map[string][]byte{}
	for _, key := range slices.Sorted(maps.Keys(a.sections)) {
		if !choice.Restore && !supported(key) {
			out.Unsupported = append(out.Unsupported, key)
			continue
		}
		if len(explicit) == 0 || explicit[key] {
			selected[key] = a.sections[key]
			out.Selected = append(out.Selected, key)
		}
	}
	if confirm != "" && (len(selected) == 0 || len(explicit) == 0 && len(out.Unsupported) > 0) {
		return out, nil, records.ErrInvalid
	}
	// Never infer an account mapping from a title or a hint.
	for source, target := range choice.Replacements {
		if !records.ValidID(source) || !records.ValidID(target) {
			return out, nil, records.ErrInvalid
		}
	}
	raw, err := json.Marshal([]any{"legacy-v1", a.checksum, choice.Restore, actor, out.Revision, out.Selected, choice.Replacements})
	if err != nil {
		return out, nil, err
	}
	out.Digest = fmt.Sprintf("%x", sha256.Sum256(raw))
	if confirm != "" && confirm != out.Digest {
		if choice.Restore {
			return out, nil, ErrRestorePreviewStale
		}
		return out, nil, records.ErrConflict
	}
	return out, selected, nil
}
