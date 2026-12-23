package postgres

// Duration fields use integer seconds, not PostgreSQL calendar intervals.
func durationCallSQL(values []string) string {
	unit := "btrim((" + values[1] + ")::text,'\"')"
	seconds := "((" + values[0] + ")::numeric * CASE " + unit + " WHEN 's' THEN 1 WHEN 'm' THEN 60 WHEN 'H' THEN 3600 WHEN 'D' THEN 86400 WHEN 'W' THEN 604800 ELSE NULL END)"
	return "(CASE WHEN " + seconds + " BETWEEN 0 AND 315576000 AND " + seconds + " = trunc(" + seconds + ") THEN (" + seconds + ")::bigint ELSE NULL END)"
}

func dateDiffCallSQL(values, kinds []string) string {
	if kinds[0] == "date" && kinds[1] == "date" {
		return "((" + values[1] + ")::date-(" + values[0] + ")::date)*86400"
	}
	if kinds[0] == "datetime" && kinds[1] == "datetime" {
		return "(extract(epoch from (" + values[1] + ")::timestamptz-(" + values[0] + ")::timestamptz)::bigint)"
	}
	start := "(" + values[0] + ")::timestamptz"
	end := "(" + values[1] + ")::timestamptz"
	if kinds[0] == "date" {
		start = "((" + values[0] + ")::date::timestamp AT TIME ZONE 'UTC')"
	}
	if kinds[1] == "date" {
		end = "((" + values[1] + ")::date::timestamp AT TIME ZONE 'UTC')"
	}
	return "(extract(epoch from " + end + "-" + start + ")::bigint)"
}

func dateArithmeticCallSQL(name string, values []string, kind string) string {
	seconds := "(" + values[1] + ")::bigint"
	sign := "+"
	if name == "DATE_SUBTRACT" {
		sign = "-"
	}
	if kind == "date" {
		return "(CASE WHEN (" + seconds + ") % 86400 = 0 AND (" + values[0] + ") IS NOT NULL THEN (" + values[0] + ")::date " + sign + " ((" + seconds + ") / 86400)::integer ELSE NULL END)"
	}
	return "(CASE WHEN (" + values[0] + ") IS NULL OR (" + seconds + ") IS NULL THEN NULL ELSE (" + values[0] + ")::timestamptz " + sign + " (" + seconds + "||' seconds')::interval END)"
}
