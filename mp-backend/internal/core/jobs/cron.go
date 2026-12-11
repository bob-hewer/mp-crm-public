package jobs

import (
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/robfig/cron/v3"
)

var parser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)

// Next returns the next matching instant strictly after after. The zone comes
// only from a named setting, never an ambient process or an inline cron prefix.
func Next(spec, zone string, after time.Time) (time.Time, error) {
	if after.IsZero() || len(spec) > 256 || len(strings.Fields(spec)) != 5 || zone == "" || zone == "Local" || len(zone) > 128 || strings.ContainsAny(spec, "=@") {
		return time.Time{}, ErrInvalid
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return time.Time{}, ErrInvalid
	}
	schedule, err := parser.Parse(spec)
	if err != nil {
		return time.Time{}, ErrInvalid
	}
	next := schedule.Next(after.In(loc))
	if next.IsZero() {
		return time.Time{}, ErrInvalid
	}
	return next.UTC(), nil
}
