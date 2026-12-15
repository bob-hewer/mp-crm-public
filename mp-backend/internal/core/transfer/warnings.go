package transfer

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

// WarningLocation identifies source configuration. Never include a record
// value, user, free-form label, expression, or raw section in the response.
type WarningLocation struct {
	Object  string `json:"object,omitempty"`
	Field   string `json:"field,omitempty"`
	Section string `json:"section,omitempty"`
	Setting string `json:"setting,omitempty"`
	Role    string `json:"role,omitempty"`
	Tab     int    `json:"tab,omitempty"`
	Widget  int    `json:"widget,omitempty"`
}

type WarningDetail struct {
	Code     string            `json:"code"`
	Count    int               `json:"count"`
	Examples []WarningLocation `json:"examples,omitempty"`
}

const maxWarningExamples = 5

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
	return l
}

func compareLocations(a, b WarningLocation) int {
	return cmp.Or(strings.Compare(a.Object, b.Object), strings.Compare(a.Section, b.Section),
		cmp.Compare(a.Tab, b.Tab), cmp.Compare(a.Widget, b.Widget), strings.Compare(a.Field, b.Field), strings.Compare(a.Setting, b.Setting), strings.Compare(a.Role, b.Role))
}

// Retain a deterministic sample even when a converter visits an unordered
// map. Repeated occurrences at one location still contribute to the count.
func (d *WarningDetail) addExample(l WarningLocation) {
	if l == (WarningLocation{}) {
		return
	}
	index, found := slices.BinarySearchFunc(d.Examples, l, compareLocations)
	if found || index >= maxWarningExamples {
		return
	}
	if len(d.Examples) == maxWarningExamples {
		d.Examples = d.Examples[:maxWarningExamples-1]
	}
	d.Examples = slices.Insert(d.Examples, index, l)
}

type warningReport struct {
	Warnings       []string
	WarningDetails []WarningDetail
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
	detail.addExample(location.checked())
}

// The publication layer joins the converted presentation to the restore.
// It must retain the converter's counts, including overlapping warning codes.
func (p *RestorePlan) SetPresentation(view Presentation) {
	p.Presentation = view
	for _, incoming := range view.WarningDetails {
		detail := p.detail(incoming.Code)
		detail.Count += incoming.Count
		for _, location := range incoming.Examples {
			detail.addExample(location)
		}
	}
}
