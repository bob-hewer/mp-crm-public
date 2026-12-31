package postgres

import (
	"fmt"

	"mpcrm/internal/core/expressions/formula"
)

// Duration fields use integer seconds, not PostgreSQL calendar intervals.
func durationCallSQL(values []string) string {
	unit := "btrim((" + values[1] + ")::text,'\"')"
	seconds := "((" + values[0] + ")::numeric * CASE " + unit + " WHEN 's' THEN 1 WHEN 'm' THEN 60 WHEN 'H' THEN 3600 WHEN 'D' THEN 86400 WHEN 'W' THEN 604800 ELSE NULL END)"
	return "(CASE WHEN " + seconds + " BETWEEN 0 AND 315576000 AND " + seconds + " = trunc(" + seconds + ") THEN (" + seconds + ")::bigint ELSE NULL END)"
}

func dateDiffCallSQL(values, kinds []string) string {
	start := "(" + values[0] + ")::timestamptz"
	end := "(" + values[1] + ")::timestamptz"
	if kinds[0] == "date" {
		start = "((" + values[0] + ")::date::timestamp AT TIME ZONE 'UTC')"
	}
	if kinds[1] == "date" {
		end = "((" + values[1] + ")::date::timestamp AT TIME ZONE 'UTC')"
	}
	return "round(abs(extract(epoch from (" + end + "-" + start + "))))::bigint"
}

func dateArithmeticCallSQL(name string, values []string, kind string) string {
	sign := "+"
	if name == "DATE_SUBTRACT" {
		sign = "-"
	}
	// Compute the admissible interval in numeric before narrowing. Keep
	// timestamps in UTC even when the SQL session uses a different zone.
	origin := "((" + values[0] + ")::timestamptz AT TIME ZONE 'UTC')"
	condition := ""
	result := "(start_at " + sign + " offset_seconds * interval '1 second') AT TIME ZONE 'UTC'"
	if kind == "date" {
		origin = "(" + values[0] + ")::date::timestamp"
		condition = " AND mod(offset_seconds,86400)=0"
		result = "start_at::date " + sign + " div(offset_seconds,86400)::integer"
	}
	return fmt.Sprintf(`(SELECT CASE WHEN extract(epoch FROM (start_at - timestamp '0001-01-01')) %s offset_seconds
 BETWEEN 0 AND %d.999999%s THEN %s END
 FROM (VALUES (%s,(%s)::numeric)) AS inputs(start_at,offset_seconds))`, sign, formula.MaxDateOffset, condition, result, origin, values[1])
}
