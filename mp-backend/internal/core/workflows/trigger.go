package workflows

import (
	"slices"
	"time"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func (tr Trigger) Scheduled() bool { return tr.Cron != "" || tr.StartAt != "" }

func (tr Trigger) HasEventCriteria() bool {
	return len(tr.Fields) != 0 || tr.FieldMode != "" || len(tr.Filter) != 0 || tr.RelationKey != "" || tr.TargetKey != ""
}

func (tr Trigger) Empty() bool {
	return !tr.Scheduled() && len(tr.Events) == 0 && !tr.HasEventCriteria() && !tr.Pipeline &&
		tr.DateField == "" && tr.WebhookKey == "" && tr.Zone == "" && tr.IntervalSeconds == 0 && tr.OffsetSeconds == 0
}

func (tr Trigger) draftIssue(object string) string {
	for _, event := range tr.Events {
		if !slices.Contains([]string{"create", "update", "restore", "delete", "purge", "relate", "unrelate", "read"}, event) &&
			!(object == "Task" && slices.Contains([]string{"task_assigned", "task_completed", "task_cancelled", "task_reopened", "task_rescheduled"}, event)) {
			return "events"
		}
	}
	if len(tr.Fields) > 200 {
		return "fields"
	}
	if tr.FieldMode != "" && tr.FieldMode != "any" && tr.FieldMode != "all" {
		return "fieldMode"
	}
	if _, err := expressions.Parse(tr.Filter, ""); err != nil {
		return "filter"
	}
	if tr.OffsetSeconds < -31536000 || tr.OffsetSeconds > 31536000 {
		return "offsetSeconds"
	}
	if tr.IntervalSeconds != 0 && (tr.IntervalSeconds < 60 || tr.IntervalSeconds > 31536000) {
		return "intervalSeconds"
	}
	return ""
}

func (tr Trigger) validate(c *metadata.Catalog, object, scope string) string {
	if tr.Scheduled() {
		if tr.Cron != "" && tr.StartAt != "" {
			return "startAt"
		}
		if _, err := tr.Next(time.Now()); scope != "object" || err != nil {
			if tr.Cron != "" {
				return "cron"
			}
			return "startAt"
		}
	}
	if tr.IntervalSeconds != 0 && tr.StartAt == "" {
		return "intervalSeconds"
	}
	if tr.OffsetSeconds != 0 && tr.DateField == "" {
		return "offsetSeconds"
	}
	if tr.Zone != "" {
		if tr.Cron == "" && tr.DateField == "" || tr.Zone == "Local" || len(tr.Zone) > 128 {
			return "zone"
		}
		if _, err := time.LoadLocation(tr.Zone); err != nil {
			return "zone"
		}
	}
	if tr.HasEventCriteria() && (len(tr.Events) == 0 || slices.Contains(tr.Events, "purge")) {
		// Irreversible erasure never leaves an inspectable event snapshot.
		return "events"
	}
	if len(tr.Events) == 1 && tr.Events[0] == "read" && (len(tr.Fields) != 0 || tr.FieldMode != "") {
		return "fields"
	}
	for i, field := range tr.Fields {
		if FieldKind(c, object, field) == "" || slices.Contains(tr.Fields[:i], field) {
			return "fields"
		}
	}
	if tr.RelationKey != "" || tr.TargetKey != "" {
		if !slices.Contains(tr.Events, "relate") && !slices.Contains(tr.Events, "unrelate") {
			return "relationKey"
		}
		if tr.RelationKey != "" {
			targets := c.RelationTargets(object, tr.RelationKey)
			if len(targets) == 0 || FieldKind(c, object, tr.RelationKey) == "" {
				return "relationKey"
			}
			if tr.TargetKey != "" && !slices.Contains(targets, tr.TargetKey) {
				return "targetKey"
			}
		}
		if tr.TargetKey != "" && !c.ObjectUse(tr.TargetKey).Visible {
			return "targetKey"
		}
	}
	return ""
}

// Next preserves the absolute phase of an interval, even if a worker runs
// late. The scheduler calls it only once for a non-repeating start.
func (tr Trigger) Next(after time.Time) (time.Time, error) {
	if tr.Cron != "" {
		return jobs.Next(tr.Cron, tr.Zone, after)
	}
	start, err := time.Parse(time.RFC3339Nano, tr.StartAt)
	if err != nil || start.IsZero() {
		return time.Time{}, records.ErrInvalid
	}
	if tr.IntervalSeconds == 0 || after.Before(start) {
		return start.UTC(), nil
	}
	period := int64(tr.IntervalSeconds)
	next := after.Unix() - (after.Unix()-start.Unix())%period
	if start.Nanosecond() <= after.Nanosecond() || next < after.Unix() {
		next += period
	}
	return time.Unix(next, int64(start.Nanosecond())).UTC(), nil
}

// Date values represent midnight in the selected zone. A datetime already
// identifies an instant and must not receive the zone offset a second time.
func (tr Trigger) Due(value string) (time.Time, error) {
	var due time.Time
	var err error
	if len(value) == len(time.DateOnly) {
		zone, err := time.LoadLocation(tr.Zone)
		if err != nil {
			return time.Time{}, records.ErrInvalid
		}
		due, err = time.ParseInLocation(time.DateOnly, value, zone)
		if err != nil {
			return time.Time{}, records.ErrInvalid
		}
	} else {
		due, err = time.Parse(time.RFC3339Nano, value)
		if err != nil {
			return time.Time{}, records.ErrInvalid
		}
	}
	return due.UTC().Add(time.Duration(tr.OffsetSeconds) * time.Second), nil
}
