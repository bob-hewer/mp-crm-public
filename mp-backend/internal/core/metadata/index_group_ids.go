package metadata

import (
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// The browser must round-trip group IDs exactly as JSON numbers.
const MaxIndexGroupID int64 = 1<<53 - 1

func indexGroupKey(fields []string) string {
	keys := slices.Clone(fields)
	slices.Sort(keys)
	return strings.Join(keys, ",")
}

// Only the first assignment depends on the members. Once saved, the ID is
// independent of both column order and any subsequent edits to the group.
func firstIndexGroupID(object, key string) int64 {
	digest := sha256.Sum256([]byte(object + "\x00" + key))
	return int64(binary.BigEndian.Uint64(digest[:]) >> 11)
}

func groupIDError(i int, code string) error {
	return AtSourcePath(fmt.Sprintf("/settings/indexes/groups/%d/id", i), InvalidSetting(code, nil, fmt.Errorf("%w: invalid index group identity", ambiguousSource)))
}

// Persisted files may contain IDs. New manager entries must omit the ID, and
// edits must identify an existing group of this object in the pinned catalog.
func assignIndexGroupIDs(object string, groups []IndexGroup, active *Catalog) error {
	if len(groups) == 0 {
		return nil
	}
	reserved := map[int64]bool{}
	previous := map[string]int64{}
	if active != nil {
		for _, group := range active.indexes[object].Groups {
			reserved[group.ID] = true
			previous[indexGroupKey(group.Fields)] = group.ID
		}
	}
	seen := map[int64]bool{}
	var pending []int
	keys := make([]string, len(groups))
	for i, group := range groups {
		keys[i] = indexGroupKey(group.Fields)
		if group.ID == 0 {
			pending = append(pending, i)
			continue
		}
		if seen[group.ID] {
			return groupIDError(i, "duplicate_index_group_id")
		}
		if active != nil {
			prior := previous[keys[i]]
			if !reserved[group.ID] || prior != 0 && prior != group.ID {
				return groupIDError(i, "invalid_index_group_id")
			}
		}
		seen[group.ID] = true
	}
	// Reserve every explicit ID before filling gaps, regardless of array order.
	// Canonical allocation order also makes the collision fallback reproducible.
	slices.SortFunc(pending, func(i, j int) int {
		return cmp.Compare(keys[i], keys[j])
	})
	for _, i := range pending {
		key := keys[i]
		id := previous[key]
		if id == 0 || seen[id] {
			id = firstIndexGroupID(object, key)
			for id == 0 || reserved[id] || seen[id] {
				id = id%MaxIndexGroupID + 1
			}
		}
		groups[i].ID = id
		seen[id] = true
	}
	return nil
}

// Mutate only omitted IDs on the validated private override. This retains
// sparse settings, order and all authorable fields in the source journal.
func fillIndexGroupIDs(object string, delta document, active *Catalog) error {
	settings, _ := delta["settings"].(document)
	indexes, _ := settings["indexes"].(document)
	entries, _ := indexes["groups"].([]any)
	if len(entries) == 0 {
		return nil
	}
	var groups []IndexGroup
	raw, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	if err = json.Unmarshal(raw, &groups); err != nil {
		return err
	}
	if err = assignIndexGroupIDs(object, groups, active); err != nil {
		return err
	}
	for i, group := range groups {
		entry := entries[i].(document)
		if _, exists := entry["id"]; !exists {
			entry["id"] = json.Number(strconv.FormatInt(group.ID, 10))
		}
	}
	return nil
}
