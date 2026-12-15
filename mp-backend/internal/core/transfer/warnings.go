package transfer

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// WarningLocation contains technical references only. The administrator may
// compare a stale board position by record UUID and column keys. Exclude row
// contents, user names, free-form labels, expressions and raw sections.
type WarningLocation struct {
	Object        string `json:"object,omitempty"`
	Field         string `json:"field,omitempty"`
	Section       string `json:"section,omitempty"`
	Setting       string `json:"setting,omitempty"`
	Role          string `json:"role,omitempty"`
	Tab           int    `json:"tab,omitempty"`
	Widget        int    `json:"widget,omitempty"`
	RecordID      string `json:"recordId,omitempty"`
	SavedColumn   string `json:"savedColumn,omitempty"`
	CurrentColumn string `json:"currentColumn,omitempty"`
}

type WarningDetail struct {
	Code     string            `json:"code"`
	Count    int               `json:"count"`
	Examples []WarningLocation `json:"examples,omitempty"`
}

func warningColumn(column string) string {
	if column == "u" {
		return column
	}
	key, ok := strings.CutPrefix(column, "v:")
	if ok && (fieldtypes.ValidOption(key) || records.ValidID(key)) {
		return column
	}
	return ""
}

// Some identifiers belong to removed fields, so they cannot be validated
// against the new catalog. Permit only bounded keys and dotted field paths.
var warningPath = regexp.MustCompile(`^(?:\$?[a-zA-Z_][a-zA-Z_0-9]*\.)*(?:\$?[a-zA-Z_][a-zA-Z_0-9]*|\*)$`)

func warningKey(key string) string {
	if len(key) > 160 || !warningPath.MatchString(key) {
		return ""
	}
	return key
}

func (l WarningLocation) checked() WarningLocation {
	if !metadata.ValidObjectKey(l.Object) {
		l.Object = ""
	}
	if !metadata.ValidRoleKey(l.Role) {
		l.Role = ""
	}
	l.Field = warningKey(l.Field)
	l.Setting = warningKey(l.Setting)
	l.Section = warningKey(l.Section)
	if l.Section == "kanban" && l.Setting == "columnMismatch" && records.ValidID(l.RecordID) {
		l.SavedColumn = warningColumn(l.SavedColumn)
		l.CurrentColumn = warningColumn(l.CurrentColumn)
	} else {
		l.RecordID, l.SavedColumn, l.CurrentColumn = "", "", ""
	}
	return l
}

func compareLocations(a, b WarningLocation) int {
	return cmp.Or(strings.Compare(a.Object, b.Object), strings.Compare(a.Section, b.Section),
		cmp.Compare(a.Tab, b.Tab), cmp.Compare(a.Widget, b.Widget), strings.Compare(a.Field, b.Field), strings.Compare(a.Setting, b.Setting), strings.Compare(a.Role, b.Role),
		strings.Compare(a.RecordID, b.RecordID), strings.Compare(a.SavedColumn, b.SavedColumn), strings.Compare(a.CurrentColumn, b.CurrentColumn))
}

// Keep every distinct location. Inserting into a sorted slice per row would
// be quadratic on a large board. Sort once when the report is handed off.
func (r *warningReport) addExample(d *WarningDetail, l WarningLocation) {
	if l == (WarningLocation{}) {
		return
	}
	if r.seen == nil {
		r.seen = make(map[string]map[WarningLocation]struct{})
	}
	if r.seen[d.Code] == nil {
		r.seen[d.Code] = make(map[WarningLocation]struct{})
	}
	if _, duplicate := r.seen[d.Code][l]; duplicate {
		return
	}
	r.seen[d.Code][l] = struct{}{}
	d.Examples = append(d.Examples, l)
}

func (r *warningReport) sortLocations() {
	for _, d := range r.WarningDetails {
		slices.SortFunc(d.Examples, compareLocations)
	}
}

type warningReport struct {
	Warnings       []string
	WarningDetails []WarningDetail
	seen           map[string]map[WarningLocation]struct{}
}

func (r *warningReport) detail(code string) *WarningDetail {
	index, found := slices.BinarySearchFunc(r.WarningDetails, code, func(d WarningDetail, key string) int {
		return strings.Compare(d.Code, key)
	})
	if !found {
		// During restoration the plan retains first-seen order. Only the
		// published review and presentation sort the legacy code list.
		r.Warnings = append(r.Warnings, code)
		r.WarningDetails = slices.Insert(r.WarningDetails, index, WarningDetail{Code: code})
	}
	return &r.WarningDetails[index]
}

func (r *warningReport) Warn(code string) {
	r.detail(code).Count++
}

func (r *warningReport) WarnAt(code string, location WarningLocation) {
	detail := r.detail(code)
	detail.Count++
	r.addExample(detail, location.checked())
}

// The publication layer joins the converted presentation to the restore.
// It must retain the converter's counts, including overlapping warning codes.
func (p *RestorePlan) SetPresentation(view Presentation) {
	p.Presentation = view
	for _, incoming := range view.WarningDetails {
		detail := p.detail(incoming.Code)
		detail.Count += incoming.Count
		for _, location := range incoming.Examples {
			p.addExample(detail, location)
		}
	}
	p.sortLocations()
}
