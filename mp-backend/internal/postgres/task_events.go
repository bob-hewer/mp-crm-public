package postgres

import (
	"bytes"
	"slices"
)

// One process starts once per journal entry, even when both its general
// update event and a more specific task event match the committed change.
func matchesTaskEvent(c *pendingChange, events []string) bool {
	if c == nil || c.Object != "Task" || c.Action != "update" && c.Action != "create" {
		return false
	}
	if assignee, ok := c.After.Links["assignee"]; ok && len(assignee) > 0 && !slices.Equal(c.Before.Links["assignee"], assignee) && slices.Contains(events, "task_assigned") {
		return true
	}
	old, next := string(c.Before.Columns["status"]), string(c.After.Columns["status"])
	if next != "" && old != next {
		switch next {
		case `"completed"`:
			if slices.Contains(events, "task_completed") {
				return true
			}
		case `"cancelled"`:
			if slices.Contains(events, "task_cancelled") {
				return true
			}
		default:
			if (old == `"completed"` || old == `"cancelled"`) && slices.Contains(events, "task_reopened") {
				return true
			}
		}
	}
	if c.Action == "update" && slices.Contains(events, "task_rescheduled") {
		for _, field := range []string{"start", "end", "deadline", "duration"} {
			if v, ok := c.After.Columns[field]; ok && !bytes.Equal(v, c.Before.Columns[field]) {
				return true
			}
		}
	}
	return false
}
